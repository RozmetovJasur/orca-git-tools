// Work on a copy of git's index while holding the lock of the real one.
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, copyFileSync, ftruncateSync, openSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, utimesSync, writeFileSync, writeSync } from 'node:fs'
import { hostname } from 'node:os'
import type { Git } from './git.ts'

/** Locks this process holds, with the git that works under each. Shared should this file ever be loaded twice. */
const held: Map<string, number | undefined> = ((globalThis as Record<symbol, unknown>)[Symbol.for('orca-git-tools.locks')] ??= new Map()) as Map<string, number | undefined>
const NOTE = 'orca-git-tools-commit.json'

const read = (file: string) => {
  try {
    return readFileSync(file, 'utf8').trim()
  } catch {
    return ''
  }
}
const link = (file: string) => {
  try {
    return readlinkSync(file)
  } catch {
    return ''
  }
}
const digest = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 16)

/** Where process ids mean the same: this machine, since this start of it, in this container. */
const MACHINE = digest(`${hostname()} ${read('/etc/machine-id')}`)
const BOOT = digest(read('/proc/sys/kernel/random/boot_id'))
const SPACE = digest(link('/proc/self/ns/pid'))

/** Names who holds a lock: this worker, and the git it has started, which lives on when the worker dies. */
const ownerText = (git?: number) => `orca-git-tools ${MACHINE} ${BOOT} ${SPACE} ${process.pid} ${git ?? 0}\n`
const OWNER = /^orca-git-tools ([0-9a-f]{16}) ([0-9a-f]{16}) ([0-9a-f]{16}) (\d{1,10}) (\d{1,10})\n$/

const runs = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

/** Whether the worker and the git (with its hooks) of an owner text are gone for certain. */
function isGone(text: string, ours: () => boolean): boolean {
  const [, machine, boot, space, worker, git] = OWNER.exec(text) ?? []
  // Unreadable, or from another machine or container, whose processes cannot be seen from here.
  if (!machine || machine !== MACHINE) return false
  if (boot !== BOOT) return true
  if (space !== SPACE) return false
  if (Number(git) > 1 && runs(-Number(git))) return false
  return Number(worker) === process.pid ? !ours() : !runs(Number(worker))
}

const text = (file: string) => {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return null
  }
}
const isAbandoned = (lock: string) => isGone(text(lock) ?? '', () => held.has(lock))

/**
 * Removes a lock whose owner is gone. Only one process at a time looks and removes: otherwise two could
 * find the same old lock, and the slower one would remove the new lock of the other.
 */
function clearAbandoned(lock: string): boolean {
  if (!isAbandoned(lock)) return false
  const gate = `${lock}-orca-git-tools-gate`
  try {
    writeFileSync(gate, '', { flag: 'wx' })
  } catch {
    // Held for an instant only; an old one was left by a process that died in that instant.
    const stat = statSync(gate, { throwIfNoEntry: false })
    if (stat && Date.now() - stat.mtimeMs > 60_000) rmSync(gate, { force: true })
    return false
  }
  try {
    if (!isAbandoned(lock)) return false
    rmSync(lock, { force: true })
    return true
  } finally {
    rmSync(gate, { force: true })
  }
}

/**
 * For the worker's end: a lock left behind would block every git command in that repository. One whose
 * git still works stays; it is cleared once that git has ended, see `recover`.
 */
export function releaseLocks(): void {
  for (const [lock, git] of held) if (!git || !runs(-git)) rmSync(lock, { force: true })
  held.clear()
}

/** What keeps a repository from being recovered or used: our own lock, living or dead, or none of ours. */
export async function ownLock(git: Git): Promise<'none' | 'live' | 'cleared'> {
  const lock = `${await gitFile(git, 'index')}.lock`
  if (!OWNER.test(text(lock) ?? '')) return 'none'
  return clearAbandoned(lock) ? 'cleared' : 'live'
}

/** Whether the index is locked by someone still at work, without waiting. */
export async function isBusy(git: Git): Promise<boolean> {
  const lock = `${await gitFile(git, 'index')}.lock`
  return statSync(lock, { throwIfNoEntry: false }) !== undefined && !isAbandoned(lock)
}

export const gitFile = async (git: Git, name: string) =>
  (await git.out(['rev-parse', '--path-format=absolute', '--git-path', name])).replace(/\r?\n$/, '')

/**
 * Copies an index together with its time: git compares that time with the times of the files to tell
 * which of them it has to read again, and a newer copy would hide changes made in the same moment.
 */
function copyIndex(from: string, to: string): boolean {
  const stat = statSync(from, { throwIfNoEntry: false })
  if (!stat) return false
  copyFileSync(from, to)
  utimesSync(to, stat.atimeMs / 1000, stat.mtimeMs / 1000)
  return true
}

export interface IndexCopy {
  /** Environment that makes git use this copy. */
  env: { GIT_INDEX_FILE: string }
  path: string
}

/** What a commit under way needs to be finished should the worker end before git does. */
export interface CommitNote {
  before: string | null
  /** The prepared index; it holds the tree of the commit. */
  index: string
  /** The real index entries of the committed paths before the commit (null: not in it). */
  entries: Record<string, { mode: string; hash: string } | null>
  /** Who makes the commit; see ownerText. */
  owner?: string
}

const notePath = (git: Git) => gitFile(git, NOTE)

/** Writes the note, runs `work` and removes the note again, also after an error: then nothing is left to finish. */
export async function withCommitNote<T>(git: Git, note: CommitNote, work: (started: (git: number) => void) => Promise<T>): Promise<T> {
  const file = await notePath(git)
  const write = (pid?: number) => {
    writeFileSync(`${file}.next`, JSON.stringify({ ...note, owner: ownerText(pid) }), { mode: 0o600 })
    renameSync(`${file}.next`, file)
  }
  write()
  try {
    return await work(write)
  } finally {
    rmSync(file, { force: true })
  }
}

const COMMIT = /^[0-9a-f]{40}$/

/** The note as this plugin would have written it, or null: an unpacked project may bring one of its own. */
function validNote(value: unknown, index: string): CommitNote | null {
  const note = value as CommitNote
  if (typeof note !== 'object' || note === null) return null
  if (note.before !== null && !(typeof note.before === 'string' && COMMIT.test(note.before))) return null
  // The copy is always beside the index.
  if (typeof note.index !== 'string' || !note.index.startsWith(`${index}-orca-git-tools-`) || !/^[0-9a-f-]{36}$/.test(note.index.slice(`${index}-orca-git-tools-`.length))) return null
  if (typeof note.entries !== 'object' || note.entries === null) return null
  const fine = (entry: { mode: string; hash: string } | null) => entry === null || (typeof entry === 'object' && /^[0-7]{6}$/.test(String(entry.mode)) && COMMIT.test(String(entry.hash)))
  return Object.values(note.entries).every(fine) ? note : null
}

/**
 * The note of a commit whose worker ended: 'none', 'busy' while the git of that commit still runs (it
 * needs the prepared index), or what to finish (null when the note is not one of ours).
 */
export async function leftNote(git: Git): Promise<'none' | 'busy' | { note: CommitNote | null; forget(): void }> {
  const file = await notePath(git)
  const content = text(file)
  if (content === null) return 'none'
  let note: CommitNote | null = null
  try {
    note = validNote(JSON.parse(content), await gitFile(git, 'index'))
  } catch {
    note = null
  }
  if (note && !isGone(note.owner ?? '', () => false)) return 'busy'
  return {
    note,
    forget() {
      rmSync(file, { force: true })
      if (note) rmSync(note.index, { force: true })
    }
  }
}

export interface LockedIndex {
  /** A new copy of the real index; `exists` is false when there is no index yet. */
  copy(): IndexCopy & { exists: boolean }
  /** Makes a copy the real index, as git does: all at once. */
  install(copy: IndexCopy): void
  /** For git commands that must not be disturbed even when this worker dies: pass it as `onStart`. */
  track(git: number): void
}

/** Runs `work` while no other git command can commit, stage or check out in this repository. */
export async function withIndexLock<T>(git: Git, work: (index: LockedIndex) => Promise<T>): Promise<T> {
  const real = await gitFile(git, 'index')
  const lock = `${real}.lock`
  const copies: string[] = []
  for (let attempt = 0; ; attempt++) {
    try {
      writeFileSync(lock, ownerText(), { flag: 'wx', mode: 0o666 })
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      if (clearAbandoned(lock)) continue
      if (attempt >= 15) throw new Error(`Another git command is working in this repository. Try again when it has finished. If none is running, a stopped one left ${lock} behind.`)
      await new Promise((done) => setTimeout(done, 200))
    }
  }
  held.set(lock, undefined)
  let installed = false
  try {
    return await work({
      copy() {
        // Beside the real one: a split index finds its shared part only there.
        const path = `${real}-orca-git-tools-${randomUUID()}`
        copies.push(path)
        return { path, env: { GIT_INDEX_FILE: path }, exists: copyIndex(real, path) }
      },
      track(git) {
        held.set(lock, git)
        // In place, never a new file: should the lock be gone already, it must not come back.
        const open = openSync(lock, 'r+')
        try {
          writeSync(open, ownerText(git), 0)
          ftruncateSync(open, Buffer.byteLength(ownerText(git)))
        } finally {
          closeSync(open)
        }
      },
      install(copy) {
        renameSync(copy.path, lock)
        renameSync(lock, real)
        installed = true
      }
    })
  } finally {
    // Not when the end of the worker already let go of it: it may be someone else's by now.
    if (!installed && held.has(lock)) rmSync(lock, { force: true })
    held.delete(lock)
    for (const path of copies) {
      rmSync(path, { force: true })
      rmSync(`${path}.lock`, { force: true })
    }
  }
}
