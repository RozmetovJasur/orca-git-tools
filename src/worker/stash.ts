import type { ActionResult, FileChange, StashEntry } from '../shared/protocol.ts'
import { allChanges, indexInfo, NO_GC, pickChanges, readIndex, stageInto } from './changes.ts'
import { lastLines, nul, type Git } from './git.ts'
import { withIndexLock } from './indexlock.ts'
import { EMPTY_TREE, parseNameStatus, readHead } from './log.ts'
import { operationInProgress } from './rebase.ts'

export async function listStashes(git: Git): Promise<StashEntry[]> {
  const result = await git.run(['stash', 'list', '-z', '--format=%H%x1f%ct%x1f%gs'])
  if (!result.ok) return []
  return result.stdout.split('\0').filter(Boolean).map((line) => {
    const [hash, time, ...message] = line.trim().split('\x1f')
    return { hash, time: Number(time) || 0, message: message.join('\x1f') }
  })
}

/** The position of a stash in the list right now; it moves when others are added or dropped. */
async function position(git: Git, hash: unknown): Promise<number> {
  const at = (await listStashes(git)).findIndex((stash) => stash.hash === hash)
  if (at < 0) throw new Error('This stash is no longer there. Refresh to see the current ones.')
  return at
}

export async function stashFiles(git: Git, hash: string): Promise<FileChange[]> {
  await position(git, hash)
  const [, base, , untracked] = (await git.out(['rev-list', '--parents', '-n1', hash, '--'])).trim().split(' ')
  const files = parseNameStatus(await git.out(['diff', '--name-status', '-z', '-M', base, hash, '--'])).map((file) => ({ ...file, base, tip: hash }))
  if (untracked) {
    const added = parseNameStatus(await git.out(['diff-tree', '--no-commit-id', '-r', '--name-status', '-z', '--root', untracked, '--']))
    files.push(...added.map((file) => ({ ...file, base: EMPTY_TREE, tip: untracked })))
  }
  return files.sort((a, b) => a.path.localeCompare(b.path))
}

export async function stash(git: Git, root: string, message: string, includeUntracked: boolean, paths?: string[]): Promise<string> {
  const operation = await operationInProgress(git)
  if (operation) throw new Error(`A ${operation} is in progress. Finish or abort it first.`)
  const args = ['--literal-pathspecs', ...NO_GC, 'stash', 'push', ...(includeUntracked ? ['--include-untracked'] : [])]
  if (message.trim()) args.push('-m', message.trim())
  const newest = async () => (await listStashes(git))[0]?.hash
  const before = await newest()
  const check = async () => {
    const after = await newest()
    if (!after || after === before) throw new Error('There are no changes to stash.')
  }
  if (!paths) {
    await git.out(args)
    await check()
    return 'Stashed the changes.'
  }
  // git would put every staged file into the stash, chosen or not: it gets an index with the chosen ones only.
  return withIndexLock(git, async (index) => {
    const files = await allChanges(git, root)
    const chosen = pickChanges(files, paths)
    if (!chosen.length) throw new Error('Select at least one file to stash.')
    const kept = chosen.find((file) => file.keptOnDisk)
    if (kept) throw new Error(`${kept.path} is removed from git but still on disk: it cannot be stashed.`)
    const taken = chosen.find((file) => file.oldPath && files.some((other) => other.path === file.oldPath))
    if (taken) throw new Error(`${taken.path} was renamed from ${taken.oldPath}, where there is a new file now: it cannot be stashed.`)
    if (!includeUntracked && chosen.some((file) => file.status === '?')) throw new Error('Unversioned files are selected: include them to stash them.')
    if (chosen.some((file) => file.status === 'U')) throw new Error('Files with conflicts cannot be stashed.')
    const { hash } = await readHead(git)
    if (!hash) throw new Error('There is no commit yet, so nothing can be stashed.')
    const own = index.copy()
    await git.out(['read-tree', '--reset', hash], { env: own.env })
    // Deleted files stay in this index: git finds out by itself that they are gone, and would not know them otherwise.
    const { present } = await stageInto(git, own.env, chosen.filter((file) => file.status !== '?' && file.status !== 'D').map((file) => ({ path: file.path, status: file.status })))
    const removed = chosen.flatMap((file) => (file.status === 'D' ? [file.path] : file.oldPath ? [file.oldPath] : []))
    const all = [...new Set([...removed, ...chosen.map((file) => file.path)])]
    const result = await git.run([...args, '--pathspec-from-file=-', '--pathspec-file-nul'], { env: own.env, input: nul(all), onStart: index.track })
    if (!result.ok) {
      const made = (await newest()) !== before
      throw new Error(`${lastLines(result.stderr || result.stdout)}${made ? '\nGit made a stash all the same: look at the files and at the stash before going on.' : ''}`)
    }
    await check()
    // The stashed files are as in HEAD again, also in the real index; the others keep what was staged.
    const next = index.copy()
    const now = await readIndex(git, own.env)
    const entries = [...new Set([...removed, ...present])].map((path) => ({ path, mode: now.get(path)?.[0].mode ?? '0', hash: now.get(path)?.[0].hash ?? null }))
    if (entries.length) await git.out(['update-index', '-z', '--index-info'], { env: next.env, input: indexInfo(entries) })
    await git.run(['update-index', '-q', '--refresh'], { env: next.env })
    index.install(next)
    return `Stashed ${chosen.length} file${chosen.length === 1 ? '' : 's'}.`
  })
}

export async function applyStash(git: Git, hash: string, drop: boolean): Promise<Pick<ActionResult, 'message' | 'warning'>> {
  await position(git, hash)
  const conflicted = async () => (await git.out(['diff', '--name-only', '--diff-filter=U', '-z'])).split('\0').filter(Boolean)
  if ((await conflicted()).length) throw new Error('There are unresolved conflicts. Resolve them first; the stash was not applied.')
  const result = await git.run(['stash', 'apply', hash])
  if (!result.ok) {
    const conflicts = await conflicted()
    if (conflicts.length) {
      const names = conflicts.slice(0, 5).join(', ') + (conflicts.length > 5 ? ` and ${conflicts.length - 5} more` : '')
      throw new Error(`The stash was applied with conflicts in ${names}. Resolve them in the files; the stash was kept.`)
    }
    throw new Error(`The stash could not be applied, or only in part; it was kept. Look at the changes before trying again.\n${lastLines(result.stderr || result.stdout, 6)}`)
  }
  if (!drop) return { message: 'Applied the stash.' }
  try {
    await dropStash(git, hash)
  } catch (error) {
    return { message: 'Applied the stash.', warning: `The stash was applied but not removed: ${error instanceof Error ? error.message : String(error)}` }
  }
  return { message: 'Applied and removed the stash.' }
}

export async function dropStash(git: Git, hash: string): Promise<string> {
  const name = `stash@{${await position(git, hash)}}`
  // `stash drop` knows positions only: look once more that this is still the one the user chose.
  if ((await git.out(['rev-parse', '--verify', name])).trim() !== hash) throw new Error('The list of stashes changed. Refresh and try again.')
  await git.out(['stash', 'drop', '-q', name])
  return `Dropped the stash. Until git cleans up, "git stash store ${hash}" brings it back.`
}
