// What differs from HEAD, and committing a part of it.
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, type Stats } from 'node:fs'
import { join, resolve } from 'node:path'
import { MAX_CHANGES, type ActionRequest, type ActionResult, type ChangedFile, type ChangesResult, type CommitInfo, type Head } from '../shared/protocol.ts'
import { lastLines, nul, type Git } from './git.ts'
import { EMPTY_TREE, fitting, readHead } from './log.ts'
import { operationInProgress, pushedTo } from './rebase.ts'
import { gitFile, isBusy, leftNote, ownLock, withCommitNote, withIndexLock } from './indexlock.ts'

export const lstat = (path: string): Stats | null => {
  try {
    return lstatSync(path)
  } catch {
    return null
  }
}

/**
 * Parses `git status --porcelain=v2 -z`. Index and disk are looked at together, as a commit of the
 * file would: `onDisk` tells whether a path removed from the index still exists. A file that was added
 * and then deleted is no change, except while `merging`: there the commit would bring it.
 */
export function parseStatus(stdout: string, onDisk: (path: string) => boolean, merging = false): ChangedFile[] {
  const files = new Map<string, ChangedFile>()
  const untracked: string[] = []
  const tokens = stdout.split('\0')
  for (let i = 0; i < tokens.length; i++) {
    const line = tokens[i]
    const kind = line[0]
    if (kind === '?') {
      // A folder here is another repository: git can only add it as a link.
      if (!line.endsWith('/')) untracked.push(line.slice(2))
      continue
    }
    if (kind !== '1' && kind !== '2' && kind !== 'u') continue
    const fields = line.split(' ')
    const [, xy, sub] = fields
    const path = fields.slice(kind === '1' ? 8 : kind === '2' ? 9 : 10).join(' ')
    const original = kind === '2' ? tokens[++i] : undefined
    if (kind === 'u') {
      files.set(path, { path, status: 'U' })
      continue
    }
    const [index, disk] = xy
    // Changes inside a submodule are committed there; here only a moved submodule commit counts.
    if (sub[0] === 'S' && sub[1] !== 'C' && index === '.') continue
    if (disk === 'D') {
      if (original && index === 'R') files.set(original, { path: original, status: 'D' })
      else if (merging || (index !== 'A' && index !== 'C')) files.set(path, { path, status: 'D' })
    } else if (index === 'D') files.set(path, { path, status: 'D', ...(onDisk(path) ? { keptOnDisk: true } : {}) })
    else if (original && (index === 'R' || disk === 'R')) files.set(path, { path, oldPath: original, status: 'R' })
    else if (index === 'A' || index === 'C' || disk === 'A') files.set(path, { path, status: 'A' })
    else files.set(path, { path, status: index === 'T' || disk === 'T' ? 'T' : 'M' })
  }
  for (const path of untracked) if (!files.has(path)) files.set(path, { path, status: '?' })
  return [...files.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}

async function readStatus(git: Git, root: string, merging: boolean): Promise<{ raw: string; files: ChangedFile[] }> {
  const raw = await git.out(['-c', 'status.renames=true', 'status', '--porcelain=v2', '-z', '--untracked-files=all', '--ignore-submodules=dirty'])
  return { raw, files: parseStatus(raw, (path) => lstat(join(root, path)) !== null, merging) }
}

/** Every difference from HEAD, however many. */
export const allChanges = async (git: Git, root: string) => (await readStatus(git, root, (await operationInProgress(git)) !== null)).files

export async function listChanges(git: Git, root: string): Promise<ChangesResult> {
  const [head, operation] = await Promise.all([readHead(git), operationInProgress(git)])
  const { raw, files } = await readStatus(git, root, operation !== null)
  const listed = files.slice(0, Math.min(MAX_CHANGES, fitting(files)))
  const stamp = createHash('sha1').update(JSON.stringify([head, operation])).update(raw)
  for (const { path } of listed) {
    const stat = lstat(join(root, path))
    stamp.update(stat ? `${stat.mtimeMs}:${stat.size}:${stat.mode};` : '-;')
  }
  return { head, operation, files: listed, truncated: files.length > listed.length, stamp: stamp.digest('hex') }
}

/** The listed changes `paths` names; refuses anything git does not list as changed right now. */
export function pickChanges(files: ChangedFile[], paths: unknown): ChangedFile[] {
  if (!Array.isArray(paths) || !paths.every((path) => typeof path === 'string')) throw new Error('Invalid file selection.')
  const byPath = new Map(files.map((file) => [file.path, file]))
  return [...new Set(paths as string[])].map((path) => {
    const file = byPath.get(path)
    if (!file) throw new Error(`${path} has no changes any more. Refresh and try again.`)
    if (path.includes('\ufffd') || file.oldPath?.includes('\ufffd')) throw new Error(`The name of ${path} is not UTF-8 text. Use git in a terminal for this file.`)
    return file
  })
}

export async function readCommitInfo(git: Git): Promise<CommitInfo> {
  const head = await readHead(git)
  const operation = await operationInProgress(git)
  let preparedMessage: string | null = null
  if (operation && operation !== 'rebase') {
    const file = await gitFile(git, 'MERGE_MSG')
    if (existsSync(file)) {
      preparedMessage = readFileSync(file, 'utf8').split(/\r?\n/).filter((line) => !line.startsWith('#')).join('\n').trim()
    }
  }
  return {
    head,
    lastMessage: head.hash ? (await git.out(['log', '-1', '--format=%B', head.hash, '--'])).replace(/\s+$/, '') : '',
    pushed: head.hash ? await pushedTo(git, head.hash) : [],
    preparedMessage
  }
}

export { gitFile }

/** `update-index --index-info` lines; an entry without a hash removes the path. */
export const indexInfo = (entries: { path: string; mode: string; hash: string | null; stage?: string }[]) =>
  nul(entries.map(({ path, mode, hash, stage = '0' }) => (hash ? `${mode} ${hash} ${stage}\t${path}` : `0 ${'0'.repeat(40)}\t${path}`)))

interface TreeChange {
  path: string
  oldMode: string
  oldHash: string
  mode: string
  hash: string
}

async function treeChanges(git: Git, from: string, to: string): Promise<TreeChange[]> {
  const tokens = (await git.out(['diff-tree', '-r', '-z', '--raw', '--no-renames', '--no-abbrev', '--ignore-submodules=none', from, to, '--'])).split('\0')
  const changes: TreeChange[] = []
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const [oldMode, mode, oldHash, hash] = tokens[i].slice(1).split(' ')
    changes.push({ path: tokens[i + 1], oldMode, oldHash, mode, hash })
  }
  return changes
}

export async function readIndex(git: Git, env?: Record<string, string>): Promise<Map<string, { mode: string; hash: string; stage: string }[]>> {
  const entries = new Map<string, { mode: string; hash: string; stage: string }[]>()
  for (const line of (await git.out(['ls-files', '-s', '-z'], { env })).split('\0')) {
    if (!line) continue
    const tab = line.indexOf('\t')
    const [mode, hash, stage] = line.slice(0, tab).split(' ')
    const path = line.slice(tab + 1)
    entries.set(path, [...(entries.get(path) ?? []), { mode, hash, stage }])
  }
  return entries
}

/**
 * Brings an index up to the new commit: committed files match it, and so do files a hook added to the
 * commit; anything else the user staged stays as it was.
 */
async function syncIndex(git: Git, env: Record<string, string>, before: string, after: string, committed: Set<string>): Promise<void> {
  const changes = await treeChanges(git, before, after)
  const others = changes.some((change) => !committed.has(change.path)) ? await readIndex(git, env) : null
  const entries = changes.filter((change) => {
    if (committed.has(change.path)) return true
    const current = others!.get(change.path)
    if (!current) return /^0+$/.test(change.oldHash)
    return current.length === 1 && current[0].stage === '0' && current[0].hash === change.oldHash && current[0].mode === change.oldMode
  })
  if (entries.length) {
    await git.out(['update-index', '-z', '--index-info'], { env, input: indexInfo(entries.map(({ path, mode, hash }) => ({ path, mode, hash: /^0+$/.test(hash) ? null : hash }))) })
  }
  // Exits with 1 merely because other files are changed.
  await git.run(['update-index', '-q', '--refresh'], { env })
}

/** Puts `chosen` into an index as they are on disk. */
export async function stageInto(git: Git, env: Record<string, string>, chosen: ChangedFile[]): Promise<{ removed: string[]; present: string[] }> {
  const removed = chosen.flatMap((file) => (file.status === 'D' ? [file.path] : file.oldPath ? [file.oldPath] : []))
  const present = chosen.filter((file) => file.status !== 'D').map((file) => file.path)
  if (removed.length) await git.out(['update-index', '--force-remove', '-z', '--stdin'], { env, input: nul(removed) })
  // --replace: a file may take the place of a folder, or the other way round.
  if (present.length) await git.out(['update-index', '--add', '--replace', '-z', '--stdin'], { env, input: nul(present) })
  return { removed, present }
}

export const NO_GC = ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false']

type CommitRequest = Extract<ActionRequest, { kind: 'commit' }>

/**
 * Commits the chosen files as they are on disk. The commit is prepared in a copy of the index (as
 * `git commit --only` does), so a failure, a refusing hook or a cancel leaves the real one untouched.
 * The real one stays locked until it matches the new commit: a commit made elsewhere in between would
 * undo this one, or be undone by it.
 */
export async function commit(git: Git, root: string, action: CommitRequest, head: Head, signal?: AbortSignal): Promise<Pick<ActionResult, 'message' | 'commit' | 'warning'>> {
  const message = typeof action.message === 'string' ? action.message.trim() : ''
  if (!message) throw new Error('Enter a commit message.')
  if (action.amend && !head.hash) throw new Error('There is no commit to amend yet.')
  return withIndexLock(git, async (index) => {
    const unmoved = async () => {
      const now = await readHead(git)
      if (now.hash !== head.hash || now.branch !== head.branch) throw new Error('Another commit was made at the same moment, so nothing was committed. Refresh and look at the changes again.')
    }
    await unmoved()
    const operation = await operationInProgress(git)
    if (operation === 'rebase') throw new Error('A rebase is in progress. Finish or abort it first.')
    const files = await allChanges(git, root)
    const chosen = pickChanges(files, action.paths)
    const conflict = files.find((file) => file.status === 'U' && (operation || chosen.includes(file)))
    if (conflict) throw new Error(`${conflict.path} has unresolved conflicts.`)
    if (!chosen.length && !action.amend && !operation) throw new Error('Select at least one file to commit.')
    if (operation) {
      if (action.amend) throw new Error(`A ${operation} is in progress: the last commit cannot be amended now.`)
      const missing = files.find((file) => file.status !== '?' && !chosen.includes(file))
      if (missing) throw new Error(`Finishing a ${operation} commits every change: select ${missing.path} too.`)
    }

    const own = index.copy()
    const { env } = own
    // Starting from the real index keeps what git knows about unchanged files, so it does not read them all.
    if (!operation) await git.out(head.hash ? ['read-tree', '--reset', head.hash] : ['read-tree', '--empty'], { env })
    const { removed, present } = await stageInto(git, env, chosen)
    if (!operation && (!action.amend || chosen.length)) {
      const same = await git.run(['diff-index', '--cached', '--quiet', '--ignore-submodules=none', head.hash ?? EMPTY_TREE, '--'], { env })
      if (same.ok) throw new Error('The selected files are the same as in the last commit: there is nothing to commit.')
    }
    const parentsOf = async (hash: string) => (await git.out(['rev-list', '--parents', '-n1', hash, '--'])).trim().split(' ').slice(1)
    const expected = !head.hash ? [] : action.amend ? await parentsOf(head.hash) : [head.hash]
    await unmoved()
    // No clean-up by git here: it would not see content that only the real index holds, and could delete it.
    const args = [...NO_GC, 'commit', '-F', '-', ...(action.amend ? ['--amend', '--allow-empty'] : []), ...(action.noVerify ? ['--no-verify'] : [])]
    // Hooks print in the user's own language and encoding.
    const staged = await readIndex(git)
    const entries = Object.fromEntries([...removed, ...present].map((path) => [path, staged.get(path)?.[0] ?? null]))
    return withCommitNote(git, { before: head.hash, index: own.path, entries }, async (started) => {
      const result = await git.run(args, { env: { ...env, LC_ALL: process.env.LC_ALL ?? '' }, input: `${message}\n`, signal, onStart: (pid) => (index.track(pid), started(pid)) })
      const { hash } = await readHead(git)
      const isOurs = async () => {
        if (!hash || hash === head.hash) return false
        const parents = await parentsOf(hash)
        if (operation ? parents[0] !== head.hash : parents.join() !== expected.join()) return false
        const tree = await git.run(['write-tree'], { env })
        return tree.ok && tree.stdout.trim() === (await git.out(['rev-parse', `${hash}^{tree}`])).trim()
      }
      // git ends with an error also when a hook fails after the commit was made.
      if (!result.ok && !(await isOurs())) {
        const output = [result.stdout, result.stderr].map((text) => text.trim()).filter(Boolean).join('\n')
        throw new Error(`Nothing was committed.\n${lastLines(output, 60)}`)
      }
      if (!hash) throw new Error('git made no commit.')
      const warnings: string[] = []
      if (!result.ok) warnings.push(`The commit was made, but a hook failed after it:\n${lastLines(result.stderr || result.stdout, 20)}`)
      else if (!operation && (await parentsOf(hash)).join() !== expected.join()) warnings.push('A hook or another program also made a commit at that moment. Look at the log before pushing.')
      try {
        // After a merge the prepared index is the commit; otherwise the user's other staged work is kept.
        const next = operation ? own : index.copy()
        if (!operation) await syncIndex(git, next.env, head.hash ?? EMPTY_TREE, hash, new Set([...removed, ...present]))
        index.install(next)
      } catch (error) {
        warnings.push(`The commit was made, but git's index could not be updated (${error instanceof Error ? error.message : String(error)}). Run "git reset" in this repository before the next commit.`)
      }
      const count = chosen.length ? `${chosen.length} file${chosen.length === 1 ? '' : 's'}` : 'the message'
      return { message: `${action.amend ? 'Amended' : 'Committed'} ${count} as ${hash.slice(0, 8)}.`, commit: hash, ...(warnings.length ? { warning: warnings.join('\n') } : {}) }
    })
  })
}

/**
 * Resolves to false when it is too early: the git of that commit, or another one, is still at work.
 *
 * Finishes a commit whose worker ended before it could update the index: without that, the next commit
 * made elsewhere would quietly undo it. Touches only entries that are still as they were before it.
 */
export async function recover(git: Git): Promise<boolean> {
  // The lock first: it may also be left from a stash or a rollback.
  if ((await ownLock(git)) === 'live') return false
  const found = await leftNote(git)
  if (found === 'none') return true
  if (found === 'busy' || (await isBusy(git))) return false
  await withIndexLock(git, async (index) => {
    const left = await leftNote(git)
    if (typeof left === 'string') return
    const { note } = left
    try {
      const { hash } = await readHead(git)
      if (!note || !hash || hash === note.before || !existsSync(note.index)) return
      const [parent = null] = (await git.out(['rev-list', '--parents', '-n1', hash, '--'])).trim().split(' ').slice(1)
      const tree = await git.run(['write-tree'], { env: { GIT_INDEX_FILE: note.index } })
      const amended = note.before !== null && parent !== note.before
      if (!tree.ok || tree.stdout.trim() !== (await git.out(['rev-parse', `${hash}^{tree}`])).trim()) return
      if (amended && parent !== ((await git.out(['rev-list', '--parents', '-n1', note.before!, '--'])).trim().split(' ')[1] ?? null)) return
      const now = await readIndex(git)
      const same = (path: string, was: { mode: string; hash: string } | null) => {
        const entry = now.get(path)
        return was ? entry?.length === 1 && entry[0].hash === was.hash && entry[0].mode === was.mode : !entry
      }
      const changes = (await treeChanges(git, note.before ?? EMPTY_TREE, hash)).filter(({ path, oldMode, oldHash }) =>
        same(path, path in note.entries ? note.entries[path] : /^0+$/.test(oldHash) ? null : { mode: oldMode, hash: oldHash })
      )
      if (!changes.length) return
      const next = index.copy()
      await git.out(['update-index', '-z', '--index-info'], { env: next.env, input: indexInfo(changes.map(({ path, mode, hash: object }) => ({ path, mode, hash: /^0+$/.test(object) ? null : object }))) })
      await git.run(['update-index', '-q', '--refresh'], { env: next.env })
      index.install(next)
    } finally {
      left.forget()
    }
  })
  return true
}

/** The absolute path of a listed file, refusing one whose folder is not a plain folder any more. */
export function diskPath(root: string, path: string): string {
  const parts = path.split('/')
  // Nothing of a git folder either, not even of a nested repository's: hooks and settings live there.
  if (!path || parts.some((part) => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')) throw new Error(`Invalid path ${path}.`)
  let at = root
  for (const part of parts.slice(0, -1)) {
    at = join(at, part)
    const stat = lstat(at)
    if (!stat) break
    if (!stat.isDirectory()) throw new Error(`${at} is in the way of ${path}: it is not a folder.`)
  }
  return resolve(root, path)
}
