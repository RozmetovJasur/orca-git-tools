import type { ActionRequest, ActionResult, CheckResult, Head, RewriteKind } from '../shared/protocol.ts'
import { BackupError, deleteUntracked, restoreBackup, rollback } from './backup.ts'
import { commit } from './changes.ts'
import { lastLines, type Git } from './git.ts'
import { fitting, readHead } from './log.ts'
import { fetchAll, fetchUpstream, push } from './push.ts'
import { applyStash, dropStash, listStashes, stash } from './stash.ts'
import {
  autostashWarning,
  operationInProgress,
  planFor,
  pushedTo,
  rangeHashes,
  readFirstParentHistory,
  runRebase,
  selectRange,
  type HistoryEntry
} from './rebase.ts'

const HASH = /^[0-9a-f]{40}$/

function assertHashes(hashes: unknown): string[] {
  if (!Array.isArray(hashes) || !hashes.length || !hashes.every((h) => typeof h === 'string' && HASH.test(h))) {
    throw new Error('Invalid commit selection.')
  }
  return hashes as string[]
}

/** `name` if it is an existing local branch. */
async function localBranch(git: Git, name: unknown): Promise<string> {
  if (typeof name !== 'string' || !name || name.startsWith('-') || !(await git.run(['show-ref', '--verify', '--quiet', `refs/heads/${name}`])).ok) {
    throw new Error(`No local branch ${String(name)}.`)
  }
  return name
}

/** `ref` if it is the full name of an existing local or remote-tracking branch. */
async function branchRef(git: Git, ref: unknown): Promise<string> {
  if (typeof ref !== 'string' || !/^refs\/(heads|remotes)\//.test(ref) || !(await git.run(['show-ref', '--verify', '--quiet', ref])).ok) {
    throw new Error(`No branch ${String(ref)}.`)
  }
  return ref
}

/** Tracked files with uncommitted changes (untracked files never block a checkout git can do). */
export async function dirtyFiles(git: Git): Promise<string[]> {
  const entries = (await git.out(['status', '--porcelain', '-z', '--untracked-files=no', '--ignore-submodules=dirty'])).split('\0')
  const files: string[] = []
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]
    if (entry.length < 4) continue
    files.push(entry.slice(3))
    if (entry[0] === 'R' || entry[0] === 'C') i++
  }
  return files
}

async function assertName(git: Git, name: string, kind: 'branch' | 'tag'): Promise<string> {
  const trimmed = name.trim()
  const args = kind === 'branch' ? ['check-ref-format', '--branch', trimmed] : ['check-ref-format', `refs/tags/${trimmed}`]
  if (!trimmed || trimmed.startsWith('-') || !(await git.run(args)).ok) throw new Error(`"${trimmed}" is not a valid ${kind} name.`)
  return trimmed
}

/** `hashes` sorted oldest first (topological), for cherry-pick. */
async function oldestFirst(git: Git, hashes: string[]): Promise<string[]> {
  const out = await git.out(['rev-list', '--no-walk=sorted', '--topo-order', ...hashes])
  const order = out.split(/\r?\n/).filter(Boolean)
  return order.reverse()
}

async function sequencer(git: Git, verb: 'cherry-pick' | 'revert', args: string[]): Promise<void> {
  // Also keeps the abort below from ending one that was started elsewhere.
  await assertIdle(git)
  const merge = (await git.out(['rev-list', '--no-walk', '--parents', ...args.filter((arg) => !arg.startsWith('-')), '--'])).split('\n').find((line) => line.trim().split(' ').length > 2)
  if (merge) throw new Error(`${merge.slice(0, 8)} is a merge commit: it cannot be ${verb === 'revert' ? 'reverted' : 'cherry-picked'} here.`)
  const result = await git.run([verb, ...args])
  if (!result.ok) {
    const reason = lastLines(result.stderr || result.stdout, 4)
    if ((await operationInProgress(git)) === verb) await git.run([verb, '--abort'])
    throw new Error(`${verb === 'revert' ? 'Revert' : 'Cherry-pick'} failed and was aborted.${reason ? `\n${reason}` : ''}`)
  }
}

/** Refuses while a merge, rebase, cherry-pick or revert is under way. */
async function assertIdle(git: Git): Promise<void> {
  const operation = await operationInProgress(git)
  if (operation) throw new Error(`A ${operation} is in progress. Finish or abort it first.`)
}

function messagesOf(history: HistoryEntry[]): Map<string, string> {
  return new Map(history.map((entry) => [entry.hash, entry.message]))
}

/** Whether a rewrite of `hashes` is possible, the commits it touches and where they were pushed. */
export async function checkRewrite(git: Git, kind: RewriteKind, hashes: string[]): Promise<CheckResult> {
  try {
    assertHashes(hashes)
    const operation = await operationInProgress(git)
    if (operation) return { ok: false, reason: `A ${operation} is in progress. Finish or abort it first.` }
    const head = await readHead(git)
    if (!head.hash) return { ok: false, reason: 'The repository has no commits.' }
    const history = await readFirstParentHistory(git)
    if (kind === 'undo') {
      if (hashes.length !== 1 || hashes[0] !== head.hash) return { ok: false, reason: 'Only the latest commit (HEAD) can be undone.' }
      if (!history[0]?.parents.length) return { ok: false, reason: 'The first commit of a repository cannot be undone.' }
      return { ok: true, pushed: await pushedTo(git, head.hash), commits: [history[0]] }
    }
    if (kind === 'squash' && hashes.length < 2) return { ok: false, reason: 'Select at least two commits to squash.' }
    if (kind === 'reword' && hashes.length !== 1) return { ok: false, reason: 'Select one commit to edit its message.' }
    const range = selectRange(history, rangeHashes(kind, hashes, history))
    const commits = range.commits.map(({ hash, subject, message }) => ({ hash, subject, message }))
    if (fitting(commits) < commits.length) return { ok: false, reason: 'There are too many commits between HEAD and the selection to rewrite here.' }
    return { ok: true, pushed: await pushedTo(git, range.commits[0].hash), commits }
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  }
}

async function rewrite(git: Git, action: Extract<ActionRequest, { kind: 'squash' | 'fixup' | 'drop' | 'reword' | 'rebase' }>): Promise<Outcome> {
  await assertIdle(git)
  const history = await readFirstParentHistory(git)
  const messages = messagesOf(history)
  if (action.kind === 'rebase') {
    const hashes = assertHashes(action.plan?.map((item) => item.hash))
    const range = selectRange(history, hashes)
    const expected = new Set(range.commits.map((c) => c.hash))
    if (hashes.length !== expected.size || !hashes.every((h) => expected.has(h))) {
      throw new Error('The branch changed since the rebase was planned. Refresh and try again.')
    }
    const warning = await runRebase(git, range.base, action.plan, messages)
    return { message: 'Rebase finished.', ...(warning ? { warning } : {}) }
  }
  const hashes = assertHashes(action.kind === 'reword' ? [action.hash] : action.hashes)
  const range = selectRange(history, rangeHashes(action.kind, hashes, history))
  const message = action.kind === 'squash' || action.kind === 'reword' ? action.message : undefined
  if ((action.kind === 'squash' || action.kind === 'reword') && !message?.trim()) throw new Error('A commit message cannot be empty.')
  const warning = await runRebase(git, range.base, planFor(action.kind, range, hashes, message), messages)
  return { message: rewritten(action.kind, hashes.length), ...(warning ? { warning } : {}) }
}

function rewritten(kind: 'squash' | 'fixup' | 'drop' | 'reword', n: number): string {
  switch (kind) {
    case 'squash':
      return `Squashed ${n} commits.`
    case 'fixup':
      return n === 1 ? 'Fixed up into the previous commit.' : `Fixed up ${n - 1} commit${n > 2 ? 's' : ''}.`
    case 'drop':
      return `Dropped ${n} commit${n > 1 ? 's' : ''}.`
    default:
      return 'Commit message updated.'
  }
}

/** Thrown when `git branch -d` refuses an unmerged branch, so the UI can offer to force it. */
class NeedsForce extends Error {}

/** What an action reports: a message, or a message with more to tell. */
type Outcome = string | Omit<ActionResult, 'ok' | 'previousHead'>

/**
 * Merges `ref` into the current branch, or rebases the branch onto it; a conflict aborts. `pulling`, like
 * git pull, leaves out commits that the remote branch itself no longer has.
 */
async function integrate(git: Git, ref: string, mode: 'merge' | 'rebase', pulling = false): Promise<Exclude<Outcome, string>> {
  await assertIdle(git)
  const short = ref.replace(/^refs\/(heads|remotes)\//, '')
  const args = mode === 'merge' ? ['merge', '--no-edit', ref] : ['rebase', '--autostash', ...(pulling ? ['--fork-point'] : []), ref]
  const result = await git.run(args)
  if (!result.ok) {
    const reason = lastLines([result.stdout, result.stderr].filter(Boolean).join('\n'), 6)
    let aborted = true
    if ((await operationInProgress(git)) === mode) aborted = (await git.run([mode, '--abort'])).ok
    const what = mode === 'merge' ? `Merging ${short}` : `Rebasing onto ${short}`
    throw new Error(`${what} failed${aborted ? ' and was aborted' : ', and it could not be aborted: look at the repository in a terminal'}.${reason ? `\n${reason}` : ''}`)
  }
  if (mode === 'rebase') {
    const warning = autostashWarning(result)
    return { message: `Rebased the current branch onto ${short}.`, ...(warning ? { warning } : {}) }
  }
  return { message: /Already up to date/i.test(result.stdout) ? `Already up to date with ${short}.` : `Merged ${short} into the current branch.` }
}

/** Actions on whatever is checked out: they must hit the branch and commit the user was looking at. */
const ON_HEAD = new Set<ActionRequest['kind']>(['cherryPick', 'revert', 'reset', 'undo', 'squash', 'fixup', 'drop', 'reword', 'rebase', 'merge', 'rebaseOnto', 'pull', 'commit'])

export async function runAction(git: Git, root: string, action: ActionRequest, expect?: Head, signal?: AbortSignal): Promise<ActionResult> {
  const before = await readHead(git)
  const previous = before.hash ? { previousHead: before.hash } : {}
  try {
    if (ON_HEAD.has(action.kind)) {
      if (!expect) throw new Error('Missing the branch this action is for.')
      if (expect.branch !== before.branch || expect.hash !== before.hash) {
        throw new Error('Another branch or commit was checked out meanwhile. Nothing was done: look at the current state and try again.')
      }
    }
    const outcome = await perform(git, root, action, expect, signal)
    return { ok: true, ...(typeof outcome === 'string' ? { message: outcome } : outcome), ...previous, head: await readHead(git) }
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : String(error),
      ...(error instanceof NeedsForce ? { needsForce: true } : {}),
      ...(error instanceof BackupError ? { backup: error.backup } : {})
    }
  }
}

async function perform(git: Git, root: string, action: ActionRequest, expect?: Head, signal?: AbortSignal): Promise<Outcome> {
  switch (action.kind) {
    case 'checkout': {
      const target = action.target?.trim()
      if (!target || target.startsWith('-')) throw new Error('Invalid checkout target.')
      const label = HASH.test(target) ? target.slice(0, 8) : target
      const args = HASH.test(target) ? ['checkout', '--detach', target, '--'] : ['checkout', target, '--']
      const before = await readHead(git)
      const go = async (): Promise<{ failed?: string; warning?: string }> => {
        const result = await git.run(args)
        if (result.ok) return {}
        const reason = lastLines(result.stderr || result.stdout, 4)
        const now = await readHead(git)
        // A hook that fails after the checkout does not undo it.
        if (now.branch !== before.branch || now.hash !== before.hash) return { warning: `${label} was checked out, but git reported:\n${reason}` }
        return { failed: reason }
      }
      const finish = (message: string, warning?: string) => ({ message, ...(warning ? { warning } : {}) })
      if (!action.stash || !(await dirtyFiles(git)).length) {
        const { failed, warning } = await go()
        if (failed !== undefined) throw new Error(failed)
        return finish(`Checked out ${label}.`, warning)
      }
      const older = (await listStashes(git))[0]?.hash
      await git.out(['stash', 'push', '-m', `git-tools: before checking out ${label}`])
      const own = (await listStashes(git))[0]?.hash
      // Nothing was put aside: there is nothing of ours to bring back either.
      const stashed = own !== undefined && own !== older
      const { failed, warning } = await go()
      if (failed !== undefined) {
        if (!stashed) throw new Error(`Checkout failed.\n${failed}`)
        const back = (await git.run(['stash', 'apply', '--index', own])).ok
        if (back) await dropStash(git, own).catch(() => undefined)
        throw new Error(`Checkout failed; ${back ? 'your changes were restored' : 'your changes are safe in the newest stash'}.\n${failed}`)
      }
      return finish(stashed ? `Checked out ${label}. Your changes are in the newest stash.` : `Checked out ${label}.`, warning)
    }
    case 'renameBranch': {
      const name = await localBranch(git, action.name)
      const newName = await assertName(git, action.newName, 'branch')
      await git.out(['branch', '-m', name, newName])
      return `Renamed ${name} to ${newName}.`
    }
    case 'deleteBranch': {
      const name = await localBranch(git, action.name)
      if ((await readHead(git)).branch === name) throw new Error('The current branch cannot be deleted.')
      if (action.force) {
        // Only the commits the user agreed to lose: the branch must not have moved since.
        const [hash] = assertHashes([action.hash])
        if ((await git.out(['rev-parse', '--verify', `refs/heads/${name}`])).trim() !== hash) throw new Error(`${name} has new commits. Look at them before deleting it.`)
      }
      const result = await git.run(['branch', action.force ? '-D' : '-d', name])
      if (!result.ok) {
        if (/not fully merged/i.test(result.stderr)) throw new NeedsForce(`${name} is not fully merged.`)
        throw new Error(lastLines(result.stderr || result.stdout, 4) || `Could not delete ${name}.`)
      }
      return `Deleted branch ${name}.`
    }
    case 'merge':
    case 'rebaseOnto':
      return integrate(git, await branchRef(git, action.ref), action.kind === 'merge' ? 'merge' : 'rebase')
    case 'pull': {
      if (action.mode !== 'merge' && action.mode !== 'rebase') throw new Error('Invalid pull mode.')
      await assertIdle(git)
      const upstream = await fetchUpstream(git, signal)
      const incoming = Number((await git.out(['rev-list', '--count', `HEAD..${upstream}`, '--'])).trim())
      if (!incoming) return 'Already up to date.'
      const result = await integrate(git, upstream, action.mode, true)
      return { ...result, message: `Pulled ${incoming} commit${incoming === 1 ? '' : 's'}.` }
    }
    case 'commit':
      return commit(git, root, action, expect!, signal)
    case 'rollback':
      return rollback(git, root, action.paths)
    case 'deleteUntracked':
      return deleteUntracked(git, root, action.paths)
    case 'restoreBackup':
      return restoreBackup(git, root, action.id)
    case 'stash':
      return stash(git, root, String(action.message ?? ''), Boolean(action.includeUntracked), action.paths)
    case 'stashApply':
      return applyStash(git, action.hash, Boolean(action.drop))
    case 'stashDrop':
      return dropStash(git, action.hash)
    case 'fetch':
      return fetchAll(git, signal)
    case 'push':
      return push(git, action, signal)
    case 'branch': {
      const [hash] = assertHashes([action.hash])
      const name = await assertName(git, action.name, 'branch')
      await git.out(action.checkout ? ['checkout', '-b', name, hash, '--'] : ['branch', name, hash])
      return action.checkout ? `Created and checked out ${name}.` : `Created branch ${name}.`
    }
    case 'tag': {
      const [hash] = assertHashes([action.hash])
      const name = await assertName(git, action.name, 'tag')
      await git.out(['tag', name, hash])
      return `Created tag ${name}.`
    }
    case 'cherryPick': {
      const hashes = await oldestFirst(git, assertHashes(action.hashes))
      await sequencer(git, 'cherry-pick', hashes)
      return `Cherry-picked ${hashes.length} commit${hashes.length > 1 ? 's' : ''}.`
    }
    case 'revert': {
      const hashes = (await oldestFirst(git, assertHashes(action.hashes))).reverse()
      await sequencer(git, 'revert', ['--no-edit', ...hashes])
      return `Reverted ${hashes.length} commit${hashes.length > 1 ? 's' : ''}.`
    }
    case 'reset': {
      const [hash] = assertHashes([action.hash])
      if (!['soft', 'mixed', 'hard', 'keep'].includes(action.mode)) throw new Error('Invalid reset mode.')
      await git.out(['reset', `--${action.mode}`, hash, '--'])
      return `Reset to ${hash.slice(0, 8)} (${action.mode}).`
    }
    case 'undo': {
      const check = await checkRewrite(git, 'undo', [action.hash])
      if (!check.ok) throw new Error(check.reason)
      const [parent] = (await git.out(['rev-list', '--parents', '-n1', action.hash, '--'])).trim().split(' ').slice(1)
      await git.out(['reset', '--soft', parent, '--'])
      return 'Commit undone; its changes are staged.'
    }
    case 'squash':
    case 'fixup':
    case 'drop':
    case 'reword':
    case 'rebase':
      return rewrite(git, action)
    default:
      throw new Error(`Unknown action ${(action as { kind: string }).kind}.`)
  }
}
