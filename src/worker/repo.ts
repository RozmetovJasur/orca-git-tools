import { existsSync, realpathSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import type { RepoInfo, ReposResult, SkippedRepo, WorkspaceChoice } from '../shared/protocol.ts'
import { createGit, type Git } from './git.ts'
import { readHead } from './log.ts'
import { operationInProgress } from './rebase.ts'

export interface Workspace {
  id: string
  path: string
}

export interface ListedWorkspace {
  id: string
  name: string
  path: string
  branch: string | null
  hostId: string | null
}

interface Context {
  branch: string
  displayName: string
  terminals?: { id: string; title?: string }[]
}

export type Match = { workspace: ListedWorkspace } | { remote: true } | { ambiguous: ListedWorkspace[] } | null

const shortBranch = (branch: string | null | undefined) => (branch ?? '').replace(/^refs\/heads\//, '')
const slashes = (path: string) => path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
const isLocal = (w: ListedWorkspace) => (!w.hostId || w.hostId === 'local') && existsSync(w.path)

/** True when `text` names `path` (Windows or MSYS spelling), not just a longer sibling path. */
export function mentions(text: string, path: string): boolean {
  const forms = [path]
  const drive = /^([a-z]):(\/.*)?$/.exec(path)
  if (drive) forms.push(`/${drive[1]}${drive[2] ?? ''}`)
  // A WSL shell shows `/home/me/repo` or `~/repo` for `\\wsl.localhost\<distro>\home\me\repo`.
  const wsl = /^\/\/wsl(?:\.localhost|\$)\/[^/]+(\/.*)$/.exec(path)
  if (wsl) {
    forms.push(wsl[1])
    const home = /^\/(?:home\/[^/]+|root)(\/.*)$/.exec(wsl[1])
    if (home) forms.push(`~${home[1]}`)
  }
  for (const form of forms) {
    for (let at = text.indexOf(form); at >= 0; at = text.indexOf(form, at + 1)) {
      if (!/[\w.-]/.test(text[at + form.length] ?? '')) return true
    }
  }
  return false
}

/**
 * Picks the listed workspace that `workspace.readContext` describes. The context carries no id or
 * path, so same-named workspaces are told apart by branch, then by the paths their terminal titles
 * show (shells usually print their cwd there), then by `prefer` (a previous choice).
 */
export function matchWorkspace(context: Context, workspaces: ListedWorkspace[], prefer?: string | null): Match {
  const named = workspaces.filter((w) => w.name === context.displayName)
  let pool = named.length ? named : workspaces.filter((w) => basename(w.path) === context.displayName)
  const sameBranch = pool.filter((w) => shortBranch(w.branch) === shortBranch(context.branch))
  if (sameBranch.length) pool = sameBranch
  const local = pool.filter(isLocal)
  if (!local.length) return pool.length ? { remote: true } : null
  if (local.length === 1) return { workspace: local[0] }

  const titles = (context.terminals ?? []).map((t) => slashes(t.title ?? '')).filter(Boolean)
  const shown = local.filter((w) => titles.some((title) => mentions(title, slashes(w.path))))
  if (shown.length === 1) return { workspace: shown[0] }
  const preferred = local.find((w) => w.id === prefer)
  if (preferred) return { workspace: preferred }
  return { ambiguous: shown.length ? shown : local }
}

let lastChoice: string | null = null

export async function focusedWorkspace(
  orca: OrcaWorkerApi,
  prefer?: string | null
): Promise<Workspace | { reason: string; choices?: WorkspaceChoice[] }> {
  const context = (await orca.host.call('workspace.readContext', {})) as Context | null
  if (!context) return { reason: 'Open a workspace to see its Git log.' }
  const { workspaces } = (await orca.host.call('workspace.list', {})) as { workspaces: ListedWorkspace[] }
  const match = matchWorkspace(context, workspaces, prefer ?? lastChoice)
  if (!match) return { reason: `Workspace "${context.displayName}" was not found.` }
  if ('remote' in match) return { reason: 'Remote workspaces (SSH, WSL, paired hosts) are not supported yet.' }
  if ('ambiguous' in match) {
    return {
      reason: `Several workspaces are named "${context.displayName}". Pick the one you are in:`,
      choices: match.ambiguous.map(({ id, name, path, branch }) => ({ id, name, path: path.replace(/(.)[\\/]+$/, '$1'), branch: shortBranch(branch) }))
    }
  }
  lastChoice = match.workspace.id
  return { id: match.workspace.id, path: match.workspace.path }
}

/** True when `path` is `folder` or inside it. */
export function pathInside(path: string, folder: string): boolean {
  const way = relative(folder, path)
  return way === '' || (way !== '..' && !way.startsWith(`..${sep}`) && !isAbsolute(way))
}

const real = (path: string) => {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

export const localWorkspaces = async (orca: OrcaWorkerApi) =>
  ((await orca.host.call('workspace.list', {})) as { workspaces: ListedWorkspace[] }).workspaces.filter(isLocal)

/**
 * The checked-out repository `path` is in. Only one with a `.git` of its own: a project can carry a
 * folder that looks like a bare repository, and git would run the programs its settings name.
 */
export async function toplevel(path: string, gitPath: string): Promise<string | null> {
  const result = await createGit(path, gitPath).run(['-c', 'safe.bareRepository=explicit', 'rev-parse', '--show-toplevel'])
  if (!result.ok) return null
  const root = resolve(result.stdout.replace(/\r?\n$/, ''))
  return existsSync(join(root, '.git')) ? root : null
}

const SKIP = new Set(['node_modules', 'vendor', 'bower_components', 'Pods', 'DerivedData', '__pycache__', 'venv', 'dist', 'build', 'target'])
const MAX_DEPTH = 4
const MAX_FOLDERS = 4000
export const MAX_REPOS = 40

/** Folders under `top` that have a `.git`, nearest first. */
export async function findRepoFolders(top: string): Promise<{ folders: string[]; truncated: boolean }> {
  const folders: string[] = []
  let level = [top]
  let seen = 0
  for (let depth = 0; depth <= MAX_DEPTH && level.length; depth++) {
    const next: string[] = []
    for (const folder of level) {
      if (++seen > MAX_FOLDERS) return { folders, truncated: true }
      const entries = await readdir(folder, { withFileTypes: true }).catch(() => [])
      if (folder !== top && entries.some((entry) => entry.name === '.git' && !entry.isSymbolicLink())) {
        if (folders.length >= MAX_REPOS) return { folders, truncated: true }
        folders.push(folder)
      }
      // Links are not followed: they could lead out of the workspace or in circles.
      for (const entry of entries) if (entry.isDirectory() && !entry.name.startsWith('.') && !SKIP.has(entry.name)) next.push(join(folder, entry.name))
    }
    level = next
  }
  return { folders, truncated: false }
}

/**
 * Settings that make git start programs while only looking at files: filters, and a partial clone, for
 * which git fetches missing files by itself, through whatever programs the settings name for that.
 */
const RUNS = /^(filter\..+\.(clean|smudge|process)|remote\..+\.(promisor|partialclonefilter)|extensions\.partialclone)$/i

/**
 * Why a repository inside the workspace is left alone, if it is. The workspace folder itself was opened
 * by the user and Orca runs git in it anyway; one lying deeper may have come with an unpacked archive.
 */
async function distrust(git: Git, folder: string, top: string, ownCommon: string | null): Promise<string | null> {
  const [gitDir, common] = (await git.out(['rev-parse', '--path-format=absolute', '--absolute-git-dir', '--git-common-dir'])).split(/\r?\n/)
  const inside = [gitDir, common].every((dir) => pathInside(real(dir), top) || (ownCommon !== null && pathInside(real(dir), real(ownCommon))))
  if (!inside) {
    // A linked worktree is known to its repository, which only `git worktree add` there can bring about.
    const back = await readFile(join(gitDir, 'gitdir'), 'utf8').catch(() => '')
    if (dirname(real(gitDir)) !== join(real(common), 'worktrees') || real(back.trim()) !== real(join(folder, '.git'))) return 'its git folder is outside the workspace'
  }
  const settings = (await git.out(['config', '--list', '--show-scope', '--name-only', '-z'])).split('\0')
  const own: string[] = []
  for (let i = 0; i + 1 < settings.length; i += 2) if (settings[i] === 'local' || settings[i] === 'worktree') own.push(settings[i + 1])
  const program = own.find((name) => RUNS.test(name))
  return program ? `its own settings can run programs (${program}); allow it with "Trust nested repositories" in the plugin's settings` : null
}

export const commonDir = async (git: Git) => (await git.out(['rev-parse', '--path-format=absolute', '--git-common-dir'])).replace(/\r?\n$/, '')

const unsupported = async (git: Git) =>
  (await git.out(['rev-parse', '--show-object-format'])).trim() === 'sha1' ? null : 'repositories with SHA-256 hashes are not supported'

const unusable = async (git: Git, folder: string, top: string, ownCommon: string | null, trustNested: boolean) =>
  (await unsupported(git)) ?? (trustNested ? null : await distrust(git, folder, top, ownCommon))

export async function resolveRepos(
  orca: OrcaWorkerApi,
  gitPath: string,
  input: { prefer?: string; workspace?: { id: string; path: string } } = {},
  trustNested = false
): Promise<{ result: ReposResult; gits: Map<string, Git> }> {
  const none = (result: ReposResult) => ({ result, gits: new Map<string, Git>() })
  const listed = await localWorkspaces(orca)
  let id: string
  if (input.workspace) {
    const { id: wanted, path } = input.workspace
    const found = listed.find((w) => w.id === wanted && w.path === path) ?? listed.find((w) => w.path === path) ?? listed.find((w) => w.id === wanted)
    if (!found) return none({ ok: false, reason: 'The workspace of this tab is no longer open in Orca.' })
    id = found.id
  } else {
    const focused = await focusedWorkspace(orca, input.prefer)
    if ('reason' in focused) return none({ ok: false, ...focused })
    id = focused.id
  }
  const workspace = listed.find((w) => w.id === id)
  if (!workspace) return none({ ok: false, reason: 'This workspace is no longer there.' })
  const top = real(workspace.path)
  const [own, { folders, truncated }] = await Promise.all([toplevel(top, gitPath), findRepoFolders(top)])
  const repos: RepoInfo[] = []
  const gits = new Map<string, Git>()
  const shared = new Set<string>()
  const skipped: SkippedRepo[] = []
  const ownCommon = own ? await commonDir(createGit(own, gitPath)) : null
  const add = async (root: string, rel: string) => {
    if (gits.has(root)) return
    const git = createGit(root, gitPath)
    const reason = rel ? await unusable(git, root, top, ownCommon, trustNested) : await unsupported(git)
    if (reason) {
      skipped.push({ rel: rel || basename(root), reason })
      return
    }
    const common = await commonDir(git)
    // Another checkout of a repository already listed: its branches and commits are the same ones.
    if (shared.has(common)) return
    shared.add(common)
    gits.set(root, git)
    repos.push(await describeRepo(git, root, rel, id))
  }
  if (own) await add(own, '')
  for (const folder of folders) {
    try {
      const root = await toplevel(folder, gitPath)
      if (root && root === resolve(folder)) await add(root, relative(top, folder).split(sep).join('/'))
    } catch (error) {
      // A broken repository does not hide the others.
      skipped.push({ rel: relative(top, folder).split(sep).join('/'), reason: error instanceof Error ? error.message : String(error) })
    }
  }
  if (!repos.length) return none({ ok: false, reason: [`There is no Git repository in ${workspace.name}.`, ...skipped.map((repo) => `${repo.rel} was left out: ${repo.reason}.`)].join('\n') })
  const [first, ...rest] = own ? repos : [null, ...repos]
  const sorted = rest.filter((repo): repo is RepoInfo => repo !== null).sort((a, b) => a.rel.localeCompare(b.rel))
  return {
    result: { ok: true, workspace: { id, name: workspace.name, path: workspace.path }, repos: first ? [first, ...sorted] : sorted, truncated, skipped },
    gits
  }
}

/** A git runner for a root a page names: a repository of a workspace open in Orca, nothing else. */
export async function openRepo(orca: OrcaWorkerApi, gitPath: string, root: string, trustNested = false): Promise<Git> {
  const refuse = (why: string) => new Error(`${root} is not a Git repository of an open workspace${why}.`)
  const tops = isAbsolute(root) ? (await localWorkspaces(orca)).map((w) => real(w.path)) : []
  const holding = tops.filter((top) => pathInside(root, top) || pathInside(top, root))
  if (!holding.length || (await toplevel(root, gitPath)) !== root) throw refuse('')
  const git = createGit(root, gitPath)
  let problem: string | null = null
  for (const top of holding) {
    // The repository a workspace folder is in, as opposed to one lying somewhere below it.
    if (pathInside(top, root)) problem = await unsupported(git)
    else {
      const own = await toplevel(top, gitPath)
      problem = await unusable(git, root, top, own ? await commonDir(createGit(own, gitPath)) : null, trustNested)
    }
    if (!problem) return git
  }
  throw refuse(`: ${problem}`)
}

async function describeRepo(git: Git, root: string, rel: string, workspaceId: string): Promise<RepoInfo> {
  const [head, operation] = await Promise.all([readHead(git), operationInProgress(git)])
  return { root, name: basename(root), rel, workspaceId, head, operation }
}

/** The open workspace that holds `path`; the one asked for when it does, else the innermost. */
export async function workspaceOf(orca: OrcaWorkerApi, path: string, prefer?: string): Promise<(Workspace & { rel: string }) | null> {
  const holding = (await localWorkspaces(orca))
    .filter((w) => pathInside(path, real(w.path)))
    .sort((a, b) => Number(b.id === prefer) - Number(a.id === prefer) || b.path.length - a.path.length)
  const found = holding[0]
  return found ? { id: found.id, path: found.path, rel: relative(real(found.path), path).split(sep).join('/') } : null
}
