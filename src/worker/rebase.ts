import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PlanItem, RangeCommit, RewriteKind } from '../shared/protocol.ts'
import { lastLines, type Git, type GitResult } from './git.ts'

export interface HistoryEntry extends RangeCommit {
  parents: string[]
}

/** How far back the first-parent history is read for a rewrite. */
export const HISTORY_LIMIT = 3000

export async function readFirstParentHistory(git: Git, limit = HISTORY_LIMIT): Promise<HistoryEntry[]> {
  const out = await git.out(['log', '--first-parent', '--format=%H%x1f%P%x1f%s%x1f%B%x1e', `-n${limit}`, 'HEAD', '--'])
  const entries: HistoryEntry[] = []
  for (const record of out.split('\x1e')) {
    const text = record.replace(/^\r?\n/, '')
    if (!text) continue
    const [hash, parents, subject, ...message] = text.split('\x1f')
    entries.push({ hash, parents: parents ? parents.split(' ') : [], subject, message: message.join('\x1f').replace(/\s+$/, '') })
  }
  return entries
}

export interface Range {
  /** Parent of the oldest rewritten commit; null to rebase from the root. */
  base: string | null
  /** Oldest first, up to HEAD. */
  commits: HistoryEntry[]
}

/** The commits from the oldest of `hashes` up to HEAD, checked to be a linear first-parent run. */
export function selectRange(history: HistoryEntry[], hashes: string[]): Range {
  if (!hashes.length) throw new Error('Select at least one commit.')
  let oldest = -1
  for (const hash of hashes) {
    const index = history.findIndex((entry) => entry.hash === hash)
    if (index < 0) throw new Error(`Commit ${hash.slice(0, 8)} is not part of the current branch.`)
    oldest = Math.max(oldest, index)
  }
  const commits = history.slice(0, oldest + 1).reverse()
  const merge = commits.find((entry) => entry.parents.length > 1)
  if (merge) throw new Error(`Can't rewrite history across the merge commit ${merge.hash.slice(0, 8)}.`)
  return { base: commits[0].parents[0] ?? null, commits }
}

/** Selected commits plus, for a single-commit fixup, the parent it folds into. */
export function rangeHashes(kind: RewriteKind, hashes: string[], history: HistoryEntry[]): string[] {
  if (kind === 'fixup' && hashes.length === 1) {
    const entry = history.find((e) => e.hash === hashes[0])
    const parent = entry?.parents[0]
    if (!parent) throw new Error('The first commit has no previous commit to fix up into.')
    return [hashes[0], parent]
  }
  return hashes
}

/**
 * The rebase plan for a context-menu action over `range`. Squash and fixup fold the selected
 * commits into the oldest one (into the parent for a single fixup), moving later ones next to it.
 */
export function planFor(
  kind: 'squash' | 'fixup' | 'drop' | 'reword',
  range: Range,
  hashes: string[],
  message?: string
): PlanItem[] {
  const selected = new Set(hashes)
  const commits = range.commits
  if (kind === 'drop') return commits.map((c) => ({ hash: c.hash, action: selected.has(c.hash) ? 'drop' : 'pick' }))
  if (kind === 'reword') {
    return commits.map((c) => (selected.has(c.hash) ? { hash: c.hash, action: 'reword', message } : { hash: c.hash, action: 'pick' }))
  }
  // squash / fixup: range[0] is the target (oldest selected, or the parent for a single fixup).
  const [target, ...rest] = commits
  const folded = rest.filter((c) => selected.has(c.hash))
  if (kind === 'squash' && folded.length === 0) throw new Error('Select at least two commits to squash.')
  const head: PlanItem = kind === 'squash' && message !== undefined
    ? { hash: target.hash, action: 'pick', message }
    : { hash: target.hash, action: 'pick' }
  return [
    head,
    ...folded.map((c): PlanItem => ({ hash: c.hash, action: 'fixup' })),
    ...rest.filter((c) => !selected.has(c.hash)).map((c): PlanItem => ({ hash: c.hash, action: 'pick' }))
  ]
}

/** A POSIX-shell single-quoted word; git runs the sequence editor and `exec` lines through sh. */
export function shQuote(text: string): string {
  return `'${text.replace(/\\/g, '/').replace(/'/g, `'\\''`)}'`
}

/**
 * The todo file for `plan`. Squash and reword become `fixup`/`pick` followed by an `exec` that
 * amends the message from a file, so git never opens an editor.
 */
export function buildTodo(
  plan: PlanItem[],
  messages: Map<string, string>,
  writeMessage: (text: string) => string
): string {
  const lines: string[] = []
  let group: { message: string; explicit?: string; reword?: string; squashes: string[] } | null = null
  const close = () => {
    if (!group) return
    let final: string | undefined = group.explicit
    if (final === undefined && group.squashes.length) final = [group.reword ?? group.message, ...group.squashes].join('\n\n')
    if (final === undefined) final = group.reword
    if (final !== undefined) {
      if (!final.trim()) throw new Error('A commit message cannot be empty.')
      lines.push(`exec git commit --amend --allow-empty --no-verify --cleanup=whitespace -F ${shQuote(writeMessage(final))}`)
    }
    group = null
  }
  const seen = new Set<string>()
  for (const item of plan) {
    if (!/^[0-9a-f]{40}$/.test(item.hash)) throw new Error(`Invalid commit ${item.hash}.`)
    if (seen.has(item.hash)) throw new Error(`Commit ${item.hash.slice(0, 8)} appears twice.`)
    seen.add(item.hash)
    const original = messages.get(item.hash) ?? ''
    switch (item.action) {
      case 'drop':
        lines.push(`drop ${item.hash}`)
        break
      case 'pick':
      case 'reword':
        close()
        lines.push(`pick ${item.hash}`)
        group = {
          message: original,
          squashes: [],
          ...(item.action === 'pick' && item.message !== undefined ? { explicit: item.message } : {}),
          ...(item.action === 'reword' ? { reword: item.message ?? original } : {})
        }
        break
      case 'fixup':
      case 'squash':
        if (!group) throw new Error(`Commit ${item.hash.slice(0, 8)} has no earlier commit to ${item.action} into.`)
        lines.push(`fixup ${item.hash}`)
        if (item.action === 'squash') group.squashes.push(item.message ?? original)
        break
      default:
        throw new Error(`Unknown rebase action ${(item as PlanItem).action}.`)
    }
  }
  close()
  return lines.join('\n') + '\n'
}

export async function operationInProgress(git: Git): Promise<'rebase' | 'merge' | 'cherry-pick' | 'revert' | null> {
  const checks: [string, 'rebase' | 'merge' | 'cherry-pick' | 'revert'][] = [
    ['rebase-merge', 'rebase'],
    ['rebase-apply', 'rebase'],
    ['MERGE_HEAD', 'merge'],
    ['CHERRY_PICK_HEAD', 'cherry-pick'],
    ['REVERT_HEAD', 'revert']
  ]
  // All of these belong to the checked-out tree, so they are in its own git folder.
  const dir = (await git.out(['rev-parse', '--absolute-git-dir'])).replace(/\r?\n$/, '')
  for (const [name, kind] of checks) if (existsSync(join(dir, name))) return kind
  // Between two commits of a longer cherry-pick or revert only its list of steps is there.
  const steps = join(dir, 'sequencer', 'todo')
  if (existsSync(steps)) return /^revert /m.test(readFileSync(steps, 'utf8')) ? 'revert' : 'cherry-pick'
  return null
}

/** Remote branches that already contain `hash`: rewriting it then needs a force push. */
export async function pushedTo(git: Git, hash: string): Promise<string[]> {
  const result = await git.run(['for-each-ref', '--contains', hash, '--format=%(refname:short)', 'refs/remotes'])
  return result.ok ? result.stdout.split(/\r?\n/).filter((name) => name && !name.endsWith('/HEAD')) : []
}

/** git ends a rebase successfully even when the changes it had put aside conflict with the result. */
export const autostashWarning = (result: GitResult): string | undefined =>
  /autostash resulted in conflicts/i.test(result.stdout + result.stderr)
    ? 'Your uncommitted changes conflict with the result, so they were not put back. They are safe in the newest stash.'
    : undefined

/** Runs `git rebase -i` with `todo` as the whole todo list; aborts and throws on any failure. */
/** Returns a warning when the uncommitted changes git put aside could not be put back. */
export async function runRebase(git: Git, base: string | null, plan: PlanItem[], messages: Map<string, string>): Promise<string | undefined> {
  const dir = mkdtempSync(join(tmpdir(), 'orca-git-log-'))
  try {
    let count = 0
    const todo = buildTodo(plan, messages, (text) => {
      const file = join(dir, `message-${++count}.txt`)
      writeFileSync(file, text.endsWith('\n') ? text : text + '\n')
      return file
    })
    const todoFile = join(dir, 'todo')
    writeFileSync(todoFile, todo)
    const result = await git.run(
      [
        '-c', 'rebase.abbreviateCommands=false',
        '-c', 'rebase.updateRefs=false',
        '-c', 'rebase.missingCommitsCheck=ignore',
        '-c', 'advice.waitingForEditor=false',
        'rebase', '-i', '--autostash', '--no-autosquash',
        // A commit that becomes empty stays: without it, the new message meant for it would go to the one before.
        '--empty=keep',
        base ?? '--root'
      ],
      {
        env: { GIT_SEQUENCE_EDITOR: `cp ${shQuote(todoFile)}`, GIT_EDITOR: ':' },
      }
    )
    if (!result.ok || (await operationInProgress(git)) === 'rebase') {
      const reason = lastLines(result.stderr || result.stdout, 4)
      if ((await operationInProgress(git)) === 'rebase') await git.run(['rebase', '--abort'])
      throw new Error(`Rebase failed and was aborted.${reason ? `\n${reason}` : ''}`)
    }
    return autostashWarning(result)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
