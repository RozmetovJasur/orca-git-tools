import { closeSync, constants, existsSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import type { FileChange } from '../shared/protocol.ts'
import { checkRewrite, dirtyFiles, runAction } from './actions.ts'
import { recoverBackups } from './backup.ts'
import { diskPath, listChanges, lstat, readCommitInfo, recover } from './changes.ts'
import { readFileDiff } from './diff.ts'
import { DIR, validDiffRequest, writeDiffAnchor, writeLogAnchor } from './difftab.ts'
import { createGit, interruptAll, type Git } from './git.ts'
import { releaseLocks } from './indexlock.ts'
import { cancelAllJobs, cancelJob, startJob, waitJob } from './jobs.ts'
import { fitting, readDetails, readLogPage, readRefs, readSelectionFiles } from './log.ts'
import { createPatch } from './patch.ts'
import { checkPush } from './push.ts'
import { commonDir, focusedWorkspace, localWorkspaces, openRepo, resolveRepos, toplevel, workspaceOf } from './repo.ts'
import { listStashes, stashFiles } from './stash.ts'
import { watchRepo, type RepoWatcher } from './watch.ts'
import { readWorkingDiff } from './workingdiff.ts'

let orcaApi: OrcaWorkerApi
const repos = new Map<string, { at: number; git: Promise<Git> }>()
const watchers = new Map<string, Promise<RepoWatcher | null>>()

async function setting<T>(key: string, fallback: T): Promise<T> {
  try {
    const value = await orcaApi.settings.get(key)
    return (value ?? fallback) as T
  } catch {
    return fallback
  }
}

const trustNested = async () => (await setting('trustNested', false)) === true
const gitPath = () => setting('gitPath', 'git').then((path) => (typeof path === 'string' && path.trim()) || 'git')

/** Repositories where nothing is left to finish of what an earlier worker had begun. */
const finished = new Set<string>()
/** What the user should know about that, by repository; shown as long as this worker runs. */
const notes = new Map<string, string[]>()

/** Finishes a commit or rollback that an earlier worker could not; when it is too early, the next request tries again. */
async function finishLeft(git: Git, root: string): Promise<void> {
  if (finished.has(root)) return
  finished.add(root)
  try {
    const told = (await recover(git)) ? await recoverBackups(git, root) : null
    if (!told) finished.delete(root)
    else if (told.length) notes.set(root, told.map((note) => `${basename(root)}: ${note}`))
  } catch (error) {
    notes.set(root, [`${basename(root)}: An interrupted action could not be put right. ${error instanceof Error ? error.message : String(error)}`])
  }
}

/** How long a repository counts as checked: one screen asks for several things at once. */
const CHECKED_MS = 1000

/**
 * A git runner for a root a page sends back. Checked again and again: the workspace may have been closed,
 * and the settings of a nested repository may name programs now that they did not name before.
 */
async function gitFor(root: unknown): Promise<Git> {
  if (typeof root !== 'string' || !root) throw new Error('Missing repository.')
  const known = repos.get(root)
  if (known && Date.now() - known.at < CHECKED_MS) return known.git
  const git = (async () => {
    const opened = await openRepo(orcaApi, await gitPath(), root, await trustNested())
    await finishLeft(opened, root)
    return opened
  })()
  const entry = { at: Date.now(), git }
  repos.set(root, entry)
  try {
    return await git
  } catch (error) {
    if (repos.get(root) === entry) repos.delete(root)
    throw error
  }
}

function limited(files: FileChange[]): { files: FileChange[]; moreFiles?: number } {
  const shown = fitting(files)
  return { files: files.slice(0, shown), ...(shown < files.length ? { moreFiles: files.length - shown } : {}) }
}

/** Keeps the folder of tab files out of `git status` when the workspace is in a repository. */
async function hideTabFiles(workspacePath: string): Promise<void> {
  const path = await gitPath()
  const root = await toplevel(workspacePath, path)
  if (!root) return
  // Put together here: git would answer with the place a link leads to.
  const file = join(await commonDir(createGit(root, path)), 'info', 'exclude')
  const pattern = `${DIR}/`
  const there = lstat(file)
  // Never through a link a project could have brought along: it would change a file elsewhere.
  if (there ? !there.isFile() : existsSync(dirname(file)) && !lstat(dirname(file))?.isDirectory()) return
  const current = there ? readFileSync(file, 'utf8') : ''
  if (current.split(/\r?\n/).includes(pattern)) return
  mkdirSync(dirname(file), { recursive: true })
  if (!lstat(dirname(file))?.isDirectory()) return
  const flag = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0)
  const open = openSync(file, flag, 0o644)
  try {
    writeSync(open, `${current && !current.endsWith('\n') ? '\n' : ''}${pattern}\n`)
  } finally {
    closeSync(open)
  }
}

async function openLogTab(workspaceId?: string, history?: { root: string; path: string }): Promise<{ ok: boolean; reason?: string }> {
  let workspace: { id: string; path: string } | undefined
  if (workspaceId) workspace = (await localWorkspaces(orcaApi)).find((w) => w.id === workspaceId)
  if (!workspace) {
    const focused = await focusedWorkspace(orcaApi)
    if ('reason' in focused) return { ok: false, reason: focused.reason }
    workspace = focused
  }
  if (history) {
    await gitFor(history.root)
    diskPath(history.root, history.path)
  }
  const path = writeLogAnchor({ workspaceId: workspace.id, path: workspace.path, ...(history ? { history: { root: history.root, path: history.path } } : {}) })
  await hideTabFiles(workspace.path)
  await orcaApi.host.call('editor.open', { workspaceId: workspace.id, path })
  return { ok: true }
}

export default function activate(orca: OrcaWorkerApi): void {
  orcaApi = orca
  for (const signal of SIGNALS) process.on(signal, onSignal)
  process.on('exit', onExit)

  orca.panels.handle('repos.resolve', async (input) => {
    const { result, gits } = await resolveRepos(orca, await gitPath(), input ?? {}, await trustNested())
    for (const [root, git] of gits) {
      await finishLeft(git, root)
      repos.set(root, { at: Date.now(), git: Promise.resolve(git) })
    }
    const told = result.ok ? result.repos.flatMap((repo) => notes.get(repo.root) ?? []) : []
    return result.ok && told.length ? { ...result, notes: told } : result
  })

  orca.panels.handle('repo.refs', async ({ root }) => readRefs(await gitFor(root)))

  orca.panels.handle('repo.watch', async ({ root }) => {
    const git = await gitFor(root)
    if (!watchers.has(root)) {
      watchers.set(
        root,
        watchRepo(git, root, () => orca.panels.post('repo.changed', { root })).catch(() => null)
      )
    }
    return { ok: (await watchers.get(root)) !== null }
  })

  orca.panels.handle('log.page', async ({ root, filter, skip, limit }) => {
    const pageSize = Number(limit ?? (await setting('pageSize', 300)))
    const size = Math.min(2000, Math.max(1, Number.isFinite(pageSize) ? Math.floor(pageSize) : 300))
    return readLogPage(await gitFor(root), filter ?? {}, Math.max(0, Math.floor(Number(skip) || 0)), size)
  })

  orca.panels.handle('commit.details', async ({ root, hash }) => readDetails(await gitFor(root), hash))

  orca.panels.handle('file.diff', async ({ root, hash, path, oldPath, base, tip, wholeFile, working }) => {
    const git = await gitFor(root)
    if (working) return readWorkingDiff(git, root, path, oldPath, Boolean(wholeFile))
    return readFileDiff(git, hash, path, oldPath, Boolean(wholeFile), base || tip ? { base: String(base), tip: String(tip) } : undefined)
  })

  orca.panels.handle('selection.files', async ({ root, hashes }) => limited(await readSelectionFiles(await gitFor(root), hashes)))

  orca.panels.handle('repo.dirty', async ({ root }) => ({ files: (await dirtyFiles(await gitFor(root))).slice(0, 2000) }))

  orca.panels.handle('changes.list', async ({ root }) => listChanges(await gitFor(root), root))

  orca.panels.handle('commit.info', async ({ root }) => readCommitInfo(await gitFor(root)))

  orca.panels.handle('stash.list', async ({ root }) => ({ stashes: await listStashes(await gitFor(root)) }))

  orca.panels.handle('stash.files', async ({ root, hash }) => limited(await stashFiles(await gitFor(root), hash)))

  orca.panels.handle('push.check', async ({ root, remote, remoteBranch }) =>
    checkPush(await gitFor(root), typeof remote === 'string' ? remote : undefined, typeof remoteBranch === 'string' ? remoteBranch : undefined)
  )

  orca.panels.handle('patch.create', async ({ root, hashes, path, overwrite }) =>
    createPatch(await gitFor(root), root, hashes, path, Boolean(overwrite))
  )

  orca.panels.handle('action.check', async ({ root, kind, hashes }) => checkRewrite(await gitFor(root), kind, hashes))

  orca.panels.handle('action.start', async ({ root, action, expect }) => {
    const git = await gitFor(root)
    const jobId = startJob(root, async (signal) => {
      try {
        return await runAction(git, root, action, expect, signal)
      } finally {
        orca.panels.post('repo.changed', { root })
      }
    })
    return { jobId }
  })

  orca.panels.handle('job.wait', ({ jobId, waitMs }) => waitJob(jobId, waitMs ?? 15_000))

  orca.panels.handle('job.cancel', async ({ jobId }) => ({ ok: cancelJob(jobId) }))

  orca.panels.handle('tab.open', (input) => openLogTab(input?.workspaceId, input?.history))

  orca.panels.handle('diff.openTab', async (input) => {
    const req = validDiffRequest(input)
    await gitFor(req.root)
    const all = await localWorkspaces(orca)
    const workspace = all.find((w) => w.id === req.workspaceId) ?? (await workspaceOf(orca, req.root))
    if (!workspace) return { ok: false, reason: 'This repository is in no open workspace.' }
    const path = writeDiffAnchor(workspace.path, req)
    await hideTabFiles(workspace.path)
    await orca.host.call('editor.open', { workspaceId: workspace.id, path })
    return { ok: true }
  })

  orca.panels.handle('file.open', async ({ root, path }) => {
    await gitFor(root)
    const file = diskPath(root, path)
    if (!existsSync(file)) return { ok: false, reason: `${path} no longer exists.` }
    const workspace = await workspaceOf(orca, file)
    if (!workspace) return { ok: false, reason: 'This file is outside the open workspaces.' }
    await orca.host.call('editor.open', { workspaceId: workspace.id, path: workspace.rel })
    return { ok: true }
  })

  orca.commands.register('open-tab', async () => {
    const result = await openLogTab()
    if (!result.ok) orca.log(`open-tab: ${result.reason}`)
    return result
  })
}

const SIGNALS: NodeJS.Signals[] = ['SIGTERM', 'SIGINT', 'SIGHUP']

/** The last moment, without time to wait: stop git and let go of its locks. A note says what is unfinished. */
function onExit(): void {
  interruptAll()
  releaseLocks()
}

/** Long enough for a hook to put files back; a merge or checkout that takes longer is finished next time. */
const END_MS = 4000

function onSignal(signal: NodeJS.Signals): void {
  // From here on a second signal ends the worker at once.
  for (const name of SIGNALS) process.removeListener(name, onSignal)
  const end = () => {
    onExit()
    process.removeListener('exit', onExit)
    process.kill(process.pid, signal)
  }
  void Promise.race([deactivate(), new Promise((done) => setTimeout(done, END_MS))]).then(end, end)
}

export async function deactivate(): Promise<void> {
  for (const watcher of watchers.values()) void watcher.then((w) => w?.close())
  watchers.clear()
  await cancelAllJobs()
  onExit()
  for (const signal of SIGNALS) process.removeListener(signal, onSignal)
  process.removeListener('exit', onExit)
}
