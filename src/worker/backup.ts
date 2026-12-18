// Rollback and deletion of files, with a copy kept inside the repository's git folder to undo them.
import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, constants, copyFileSync, createReadStream, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statfsSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { ActionResult, ChangedFile } from '../shared/protocol.ts'
import { allChanges, diskPath, indexInfo, lstat, pickChanges, readIndex } from './changes.ts'
import { nul, type Git } from './git.ts'
import { gitFile, isBusy, withIndexLock, type LockedIndex } from './indexlock.ts'
import { readHead } from './log.ts'

const KEEP = 50
const ID = /^\d{13}-[0-9a-f]{8}$/
const SUBMODULE = '160000'

/** A rollback or deletion that stopped half way; what it did until then can be undone with `backup`. */
export class BackupError extends Error {
  readonly backup: string
  constructor(message: string, backup: string) {
    super(message)
    this.backup = backup
  }
}

interface Entry {
  path: string
  /**
   * What was on disk: a file now in the backup folder, a link's target, or nothing. 'same' when the
   * action does not touch the file, only git's index.
   */
  before: { file: string; mode: number } | { link: string } | 'none' | 'same'
  index: { mode: string; hash: string; stage: string }[]
  /** Fingerprints of what was on disk before and after the action; empty until it has ended. */
  was: string
  after: string
  /** The version git writes back, if any. */
  head?: string
}

/** backup.json. `done` is false from before the first file is moved until the action has ended. */
interface Note {
  done: boolean
  entries: Entry[]
}

/** Tells two states of a path apart: its content, its link target, or that nothing is there. */
async function fingerprint(path: string, mode?: number): Promise<string> {
  const stat = lstat(path)
  if (!stat) return 'missing'
  if (stat.isSymbolicLink()) return `link:${readlinkSync(path)}`
  if (!stat.isFile()) return 'other'
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer)
  return `file:${(mode ?? stat.mode) & 0o111 ? 'x' : '-'}:${hash.digest('hex')}`
}

const folder = (git: Git) => gitFile(git, 'orca-git-tools-backup')

interface Backup {
  id: string
  dir: string
  entries: Entry[]
}

function writeNote(dir: string, note: Note): void {
  const next = join(dir, 'backup.next')
  writeFileSync(next, JSON.stringify(note), { mode: 0o600 })
  renameSync(next, join(dir, 'backup.json'))
}

/**
 * Checks that everything can be kept, and writes down which file will be moved where: should the worker
 * end half way, nothing is left without its name. No file is touched yet.
 */
async function prepare(git: Git, root: string, paths: string[], indexOnly: Set<string>, head = new Map<string, { hash: string }>()): Promise<Backup> {
  const index = await readIndex(git)
  let size = 0
  const entries: Entry[] = []
  for (const [i, path] of paths.entries()) {
    const entry: Entry = { path, before: 'same', index: index.get(path) ?? [], was: '', after: '', ...(head.has(path) ? { head: head.get(path)!.hash } : {}) }
    entries.push(entry)
    if (indexOnly.has(path)) continue
    const stat = lstat(diskPath(root, path))
    entry.before = !stat ? 'none' : stat.isSymbolicLink() ? { link: readlinkSync(join(root, path)) } : { file: `f${i}`, mode: stat.mode & 0o777 }
    if (!stat) continue
    if (stat.isDirectory()) {
      const submodule = index.get(path)?.[0].mode === SUBMODULE
      throw new Error(submodule ? `${path} is a submodule: use "git submodule update" in a terminal. Nothing was changed.` : `${path} is a folder now: it is in the way. Nothing was changed.`)
    }
    if (!stat.isFile() && !stat.isSymbolicLink()) throw new Error(`${path} is not a plain file. Nothing was changed.`)
    size += stat.size
  }
  const base = await folder(git)
  mkdirSync(base, { recursive: true, mode: 0o700 })
  const disk = statfsSync(base)
  // Only needed when the git folder is on another disk than the files, but then it must fit.
  if (size > disk.bavail * disk.bsize * 0.9) throw new Error('There is not enough space on the disk to keep a copy. Nothing was changed.')
  const id = `${Date.now()}-${randomBytes(4).toString('hex')}`
  const dir = join(base, id)
  mkdirSync(dir, { mode: 0o700 })
  writeNote(dir, { done: false, entries })
  return { id, dir, entries }
}

let entryNumber = 0

/**
 * Moves what is at the entry's path into the backup. Moving, not copying, keeps whatever was written
 * to the file until the last moment.
 */
async function take(root: string, dir: string, entry: Entry): Promise<void> {
  const path = diskPath(root, entry.path)
  const stat = lstat(path)
  if (!stat) {
    entry.before = 'none'
    entry.was = 'missing'
    return
  }
  if (stat.isSymbolicLink()) {
    entry.before = { link: readlinkSync(path) }
    entry.was = `link:${entry.before.link}`
    unlinkSync(path)
    return
  }
  if (!stat.isFile()) throw new Error(`${entry.path} is not a plain file.`)
  const name = typeof entry.before === 'object' && 'file' in entry.before ? entry.before.file : `g${entryNumber++}`
  const copy = join(dir, name)
  const copied = () => {
    copyFileSync(path, copy, constants.COPYFILE_EXCL)
    unlinkSync(path)
  }
  // A file with a second name elsewhere is copied: what happens to the copy must not happen to that one.
  if (stat.nlink > 1) copied()
  else {
    try {
      renameSync(path, copy)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
      copied()
    }
  }
  entry.before = { file: name, mode: stat.mode & 0o777 }
  // It may hold secrets: for the user alone, and readable again whatever its mode was.
  chmodSync(copy, 0o600)
  entry.was = await fingerprint(copy, stat.mode)
}

/** Notes what the action left behind, and forgets the oldest backups. */
async function finish(root: string, { dir, entries }: Backup): Promise<void> {
  for (const entry of entries) if (entry.before !== 'same') entry.after = await fingerprint(join(root, entry.path))
  writeNote(dir, { done: true, entries })
  const base = dirname(dir)
  const old = readdirSync(base).filter((name) => ID.test(name)).sort().reverse().slice(KEEP)
  for (const name of old) rmSync(join(base, name), { recursive: true, force: true })
}

const plural = (n: number) => `${n} file${n === 1 ? '' : 's'}`
const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** Runs the part that changes things; whatever happens in it, the backup is complete afterwards. */
async function guarded(root: string, backup: Backup, work: () => Promise<void>): Promise<void> {
  let problem: unknown
  try {
    await work()
  } catch (error) {
    problem = error ?? new Error('Unknown error')
  }
  try {
    await finish(root, backup)
  } catch (error) {
    throw new Error(`${problem ? `${reasonOf(problem)}\n` : ''}The note about the backup could not be written (${reasonOf(error)}). The files are in ${backup.dir}.`)
  }
  if (problem) throw new BackupError(`Stopped half way: ${reasonOf(problem)}\nUndo brings back what was changed. The files are in ${backup.dir}.`, backup.id)
}

/** The lock is taken before any file is moved: another git command at work means that nothing happens at all. */
export const rollback = (git: Git, root: string, paths: string[]) => withIndexLock(git, (index) => rollbackLocked(git, root, paths, index))

async function rollbackLocked(git: Git, root: string, paths: string[], index: LockedIndex): Promise<Pick<ActionResult, 'message' | 'backup'>> {
  const files = await allChanges(git, root)
  const chosen = pickChanges(files, paths)
  if (!chosen.length) throw new Error('Select at least one file.')
  const unversioned = chosen.find((file) => file.status === '?')
  if (unversioned) throw new Error(`${unversioned.path} is not in git: there is nothing to go back to.`)
  for (const { path, oldPath } of chosen) {
    if (oldPath && files.some((file) => file.path === oldPath) && !chosen.some((file) => file.path === oldPath)) {
      throw new Error(`${path} was renamed from ${oldPath}, where there is a new file now. Move that one away first.`)
    }
  }
  const { hash } = await readHead(git)
  // Added files only leave the index. A file kept on disk after `git rm --cached` comes back to the index alone.
  const added = chosen.filter((file) => file.status === 'A')
  const indexOnly = new Set(chosen.filter((file) => file.status === 'A' || file.keptOnDisk).map((file) => file.path))
  const touched = [...new Set(chosen.filter((file) => !indexOnly.has(file.path)).flatMap((file) => (file.oldPath ? [file.path, file.oldPath] : [file.path])))]
  const all = [...new Set([...indexOnly, ...touched])]
  const head = new Map<string, { path: string; mode: string; hash: string }>()
  if (hash) {
    const wanted = new Set(all)
    for (const line of (await git.out(['ls-tree', '-r', '-z', hash])).split('\0')) {
      const tab = line.indexOf('\t')
      const path = line.slice(tab + 1)
      const [mode, , object] = line.slice(0, tab).split(' ')
      if (tab > 0 && wanted.has(path)) head.set(path, { path, mode, hash: object })
    }
  }
  const backup = await prepare(git, root, all, indexOnly, head)
  await guarded(root, backup, async () => {
    const onDisk = backup.entries.filter((entry) => !indexOnly.has(entry.path))
    for (const entry of onDisk) await take(root, backup.dir, entry)
    // Every path first leaves the index (which also ends a conflict), then HEAD's version comes back.
    const next = index.copy()
    await git.out(['update-index', '-z', '--index-info'], { env: next.env, input: indexInfo(all.map((path) => ({ path, mode: '0', hash: null }))) })
    if (head.size) await git.out(['update-index', '-z', '--index-info'], { env: next.env, input: indexInfo([...head.values()]) })
    const write = touched.filter((path) => head.has(path))
    // Without -f: a file that appeared meanwhile is not overwritten.
    if (write.length) await git.out(['checkout-index', '-z', '--stdin'], { env: next.env, input: nul(write), onStart: index.track })
    const missing = write.find((path) => !lstat(join(root, path)))
    if (missing) throw new Error(`git did not write ${missing}.`)
    await git.run(['update-index', '-q', '--refresh'], { env: next.env })
    index.install(next)
  })
  const stay = added.length ? ` ${plural(added.length)} stayed on disk, unversioned.` : ''
  return { message: `Rolled back ${plural(chosen.length)}.${stay}`, backup: backup.id }
}

export const deleteUntracked = (git: Git, root: string, paths: string[]) => withIndexLock(git, () => deleteLocked(git, root, paths))

async function deleteLocked(git: Git, root: string, paths: string[]): Promise<Pick<ActionResult, 'message' | 'backup'>> {
  const chosen: ChangedFile[] = pickChanges(await allChanges(git, root), paths)
  if (!chosen.length) throw new Error('Select at least one file.')
  const tracked = chosen.find((file) => file.status !== '?')
  if (tracked) throw new Error(`${tracked.path} is in git: use Rollback for it.`)
  const backup = await prepare(git, root, chosen.map((file) => file.path), new Set())
  await guarded(root, backup, async () => {
    for (const entry of backup.entries) await take(root, backup.dir, entry)
  })
  return { message: `Deleted ${plural(chosen.length)}.`, backup: backup.id }
}

/** Reads the note of a backup, trusting nothing in it that could lead elsewhere. */
function readBackup(dir: string): Note {
  let note: Note
  try {
    note = JSON.parse(readFileSync(join(dir, 'backup.json'), 'utf8')) as Note
  } catch {
    throw new Error('This backup is no longer there.')
  }
  const fine = (entry: Entry) =>
    typeof entry.path === 'string' &&
    (entry.before === 'same' || entry.before === 'none' || ('link' in entry.before ? typeof entry.before.link === 'string' : /^[fg]\d+$/.test(entry.before.file) && Number.isInteger(entry.before.mode))) &&
    entry.index.every(({ mode, hash, stage }) => /^[0-7]{6}$/.test(mode) && /^[0-9a-f]{40}$/.test(hash) && /^[0-3]$/.test(stage))
  if (!Array.isArray(note?.entries) || !note.entries.every(fine)) throw new Error('The note of this backup is damaged.')
  return note
}

export const restoreBackup = (git: Git, root: string, id: unknown) => withIndexLock(git, (index) => restoreLocked(git, root, id, index))

async function restoreLocked(git: Git, root: string, id: unknown, index: LockedIndex): Promise<Pick<ActionResult, 'message'>> {
  if (typeof id !== 'string' || !ID.test(id)) throw new Error('Unknown backup.')
  const dir = join(await folder(git), id)
  const { done, entries } = readBackup(dir)
  const left: Entry[] = []
  const kept: string[] = []
  for (const entry of entries) {
    if (entry.before === 'same') continue
    const now = await fingerprint(diskPath(root, entry.path))
    if (!done) {
      // The worker ended half way, so only what was really moved comes back, and nothing newer is overwritten.
      const moved = entry.before !== 'none' && ('link' in entry.before || lstat(join(dir, entry.before.file)))
      if (!moved) continue
      const gitsOwn = now !== 'missing' && entry.head !== undefined && (await git.run(['hash-object', '--', entry.path])).stdout.trim() === entry.head
      if (now === 'missing' || gitsOwn) left.push(entry)
      else if (!('link' in (entry.before as object))) kept.push(entry.path)
      continue
    }
    // Already back: an earlier try stopped half way.
    if (now === entry.was) continue
    if (now !== entry.after) throw new Error(`${entry.path} was changed since, so nothing was restored. The copies are in ${dir}.`)
    left.push(entry)
  }
  for (const { path, before } of left) {
    const target = diskPath(root, path)
    if (before === 'none' || before === 'same') {
      rmSync(target, { force: true })
      continue
    }
    mkdirSync(dirname(target), { recursive: true })
    // Written beside it and moved over it: never half a file, never through a link.
    const next = join(dirname(target), `.orca-git-tools-${randomBytes(6).toString('hex')}`)
    try {
      if ('link' in before) symlinkSync(before.link, next)
      else {
        copyFileSync(join(dir, before.file), next, constants.COPYFILE_EXCL)
        chmodSync(next, before.mode & 0o777)
      }
      renameSync(next, target)
    } catch (error) {
      rmSync(next, { force: true })
      throw new Error(`Not everything was restored: ${reasonOf(error)}. Undo can be tried again; the copies are in ${dir}.`)
    }
  }
  const next = index.copy()
  const back = entries.filter(({ path }) => !kept.includes(path))
  await git.out(['update-index', '-z', '--index-info'], { env: next.env, input: indexInfo(back.map(({ path }) => ({ path, mode: '0', hash: null }))) })
  const staged = back.flatMap(({ path, index: was }) => was.map((entry) => ({ path, ...entry })))
  if (staged.length) await git.out(['update-index', '-z', '--index-info'], { env: next.env, input: indexInfo(staged) })
  await git.run(['update-index', '-q', '--refresh'], { env: next.env })
  index.install(next)
  if (!done) {
    for (const entry of entries) entry.was = entry.after = entry.before === 'same' ? '' : await fingerprint(join(root, entry.path))
    writeNote(dir, { done: true, entries })
  }
  const rest = kept.length ? ` ${kept.slice(0, 5).join(', ')}${kept.length > 5 ? ` and ${kept.length - 5} more` : ''} changed since and stayed as now; the older version is in ${dir}.` : ''
  return { message: `Restored ${plural(done ? entries.length : left.length)}.${rest}` }
}

/**
 * Brings back the files of a rollback or deletion whose worker ended half way. Resolves to what to tell
 * the user, or null when it is too early for that.
 */
export async function recoverBackups(git: Git, root: string): Promise<string[] | null> {
  const base = await folder(git)
  const told: string[] = []
  if (!lstat(base)?.isDirectory()) return told
  for (const id of readdirSync(base).filter((name) => ID.test(name)).sort().reverse().slice(0, 5)) {
    let note: Note
    try {
      note = readBackup(join(base, id))
    } catch {
      continue
    }
    if (note.done) continue
    if (await isBusy(git)) return null
    told.push(`A rollback or deletion was interrupted. ${(await restoreBackup(git, root, id)).message}`)
  }
  return told
}
