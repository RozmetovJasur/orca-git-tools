// The Git Log page's shared state: every repository of the workspace, what is loaded of each, the merged rows and the selection.
import type { CommitRow, WorkspaceChoice, SkippedRepo } from '../shared/protocol.ts'
import type { DiffMode } from './diff.ts'
import type { GraphRow } from './graph.ts'
import { headOf, mergeRefs, type LogRow, type RepoState, type UiFilter } from './repos.ts'

export const MODE = document.body.dataset.mode === 'editor' ? 'editor' : 'panel'
const PREFS_KEY = `git-log.prefs.${MODE}`

export interface Prefs {
  branches: boolean
  details: boolean
  regex: boolean
  matchCase: boolean
  branchesWidth: number
  detailsWidth: number
  detailsHeight: number
  /** Height of the commit message area under the changed files. */
  messageHeight: number
  collapsed: string[]
  /** Workspace picked by the user, keyed by the ids of the same-named workspaces it was picked among. */
  picked: Record<string, string>
  pullMode: 'merge' | 'rebase'
  diffMode?: DiffMode
  diffWholeFile?: boolean
}

export const prefs: Prefs = {
  branches: MODE === 'editor',
  details: true,
  regex: false,
  matchCase: false,
  branchesWidth: 220,
  detailsWidth: 340,
  detailsHeight: 220,
  messageHeight: 150,
  collapsed: ['tags'],
  picked: {},
  pullMode: 'merge',
  ...(() => {
    try {
      return JSON.parse(localStorage.getItem(PREFS_KEY) ?? '{}')
    } catch {
      return {}
    }
  })()
}
export const savePrefs = () => localStorage.setItem(PREFS_KEY, JSON.stringify(prefs))

/** What is loaded of one repository's log. */
export interface Source {
  root: string
  rows: LogRow[]
  hasMore: boolean
  /** The first page has arrived (an unloaded repository holds the merged log back). */
  loaded: boolean
  loading: boolean
  /** Loading the first page failed: the repository is left out and named in a banner. */
  error: string | null
  /** Loading a later page failed. */
  moreError: string | null
  /** A response is stale when the token it started with is no longer current. */
  token: number
}

export const S = {
  workspace: null as { id: string; name: string; path: string } | null,
  /** The workspace holds more repositories than the worker lists. */
  truncated: false,
  skipped: [] as SkippedRepo[],
  notes: [] as string[],
  repos: [] as RepoState[],
  sources: new Map<string, Source>(),
  colors: new Map<string, number>(),
  choices: [] as WorkspaceChoice[],
  /** Why no repository could be resolved. */
  loadError: null as string | null,
  filter: {} as UiFilter,
  /** The history of one file, when that is what the log shows. */
  history: null as { root: string; path: string } | null,
  rows: [] as LogRow[],
  graph: [] as GraphRow[],
  /** Repositories the merge waits for. */
  needs: [] as string[],
  hasMore: false,
  indexByKey: new Map<string, number>(),
  perRepo: new Map<string, { reachable: Set<string>; mainline: CommitRow[] }>(),
  selected: new Set<string>(),
  anchor: -1,
  cursor: -1,
  /** Select HEAD's commit once the log of a newly opened single repository loads. */
  selectHead: false,
  /** Bumped by every reload: long loops (jumping to a commit) stop when it changes. */
  generation: 0,
  /** Bumped by every start(): an answer that began under an older one belongs to a workspace we may have left. */
  epoch: 0
}

/** The page's views, filled in by app.ts: modules call them after changing the state. */
export const hooks = {
  renderRows: () => {},
  renderEmpty: () => {},
  renderTree: () => {},
  renderStatus: () => {},
  updateDetails: () => {},
  updateFilterBar: () => {},
  renderProblems: () => {},
  /** Repositories changed: layout details (stripe, repository filter) follow. */
  reposChanged: () => {},
  /** Remembers which row is at the top of the view; the returned function puts it back in place after the rows changed. */
  captureScroll: (): (() => void) => () => {}
}

export const repoOf = (root: string) => S.repos.find((r) => r.info.root === root)
export const multi = () => S.repos.length > 1
export const mergedRefs = () => mergeRefs(S.repos.map((r) => ({ root: r.info.root, refs: r.refs })))

/** Repositories the Repository filter leaves on. */
export const shownRepos = () => (S.filter.repos?.length ? S.repos.filter((r) => S.filter.repos!.includes(r.info.root)) : S.repos)

export const isFiltered = () =>
  Boolean(S.filter.text?.trim() || S.filter.users?.length || S.filter.since || S.filter.until || S.filter.paths?.length || S.history)

export const headHash = (root: string) => {
  const repo = repoOf(root)
  return repo ? headOf(repo).hash : null
}

export const anyLoading = () => [...S.sources.values()].some((s) => s.loading || !s.loaded)
