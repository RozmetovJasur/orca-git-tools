// Loading: the repositories of the workspace, their branches and their log pages, merged into one list.
import type { CommitRow, LogFilter, RepoInfo, SkippedRepo } from '../shared/protocol.ts'
import { api, errorMessage, orca } from './api.ts'
import { renderProblems } from './banner.ts'
import { computeGraph } from './graph.ts'
import { reachableFrom } from './format.ts'
import { MODE, S, anyLoading, hooks, isFiltered, mergedRefs, prefs, repoOf, savePrefs, type Source } from './logstate.ts'
import { mergeSources } from './merge.ts'
import { assignColors, graphInputs, headOf, joinPage, pageSkip, repoFilter, repoLabels, rowKey, type LogRow, type RepoState, type UiFilter } from './repos.ts'

/** Rows asked for in one request when a refresh reloads what was loaded (the worker answers at most 2000, fewer when they are large). */
const RELOAD_CHUNK = 2000
const KEEP_ABOVE = 300

export const problems = () => renderProblems((root) => void refreshRepo(root))

const sourceOf = (root: string): Source => {
  let src = S.sources.get(root)
  if (!src) S.sources.set(root, (src = { root, rows: [], hasMore: true, loaded: false, loading: false, error: null, moreError: null, token: 0 }))
  return src
}
const toRow = (root: string) => (commit: CommitRow): LogRow => ({ ...commit, root, key: rowKey(root, commit.hash) })
const filterOf = (repo: RepoState): LogFilter | null => repoFilter(repo.info.root, S.filter, repo.refs, S.history)

// ---------- Merging ----------

/** Rebuilds the merged rows, the graph and the per-repository reachability from what is loaded. */
export function recompute(): void {
  const merged = mergeSources(
    S.repos.map((repo) => {
      const src = sourceOf(repo.info.root)
      return { id: repo.info.root, rows: src.rows, hasMore: src.hasMore || !src.loaded, failed: Boolean(src.error) }
    })
  )
  S.rows = merged.rows.map((m) => m.row)
  S.needs = merged.needs
  S.hasMore = merged.needs.length > 0
  S.indexByKey = new Map(S.rows.map((row, i) => [row.key, i]))
  S.graph = computeGraph(graphInputs(S.rows), isFiltered())
  S.perRepo = new Map()
  for (const repo of S.repos) {
    const root = repo.info.root
    const own = S.rows.filter((r) => r.root === root)
    const byHash = new Map(own.map((r) => [r.hash, r]))
    const head = headOf(repo).hash
    const mainline: CommitRow[] = []
    for (let c = head ? byHash.get(head) : undefined; c; c = byHash.get(c.parents[0] ?? '')) mainline.push(c)
    S.perRepo.set(root, { reachable: reachableFrom(head, own), mainline })
  }
}

function changed(): void {
  const restoreScroll = hooks.captureScroll()
  recompute()
  if (!anyLoading()) {
    for (const key of [...S.selected]) if (!S.indexByKey.has(key)) S.selected.delete(key)
    if (S.selectHead) {
      S.selectHead = false
      const head = S.repos.length === 1 ? headOf(S.repos[0]).hash : null
      const index = head ? S.indexByKey.get(rowKey(S.repos[0].info.root, head)) : undefined
      if (index !== undefined && !S.selected.size) {
        S.selected.add(S.rows[index].key)
        S.anchor = index
      }
    }
    S.cursor = S.selected.size ? Math.min(...[...S.selected].map((k) => S.indexByKey.get(k)!)) : -1
    if (S.anchor >= S.rows.length) S.anchor = S.cursor
  }
  problems()
  restoreScroll()
  hooks.renderRows()
  hooks.updateDetails()
}

// ---------- Log pages ----------

async function loadSource(root: string, keep: boolean): Promise<void> {
  const repo = repoOf(root)
  if (!repo) return
  const src = sourceOf(root)
  const token = ++src.token
  const epoch = S.epoch
  const stale = () => token !== src.token || epoch !== S.epoch
  const filter = filterOf(repo)
  // A refresh reloads as many rows as there were, so the list never shrinks under the scroll position and the selection.
  const target = keep ? pageSkip(src.rows) : 0
  src.moreError = null
  if (!keep || !filter) {
    src.rows = []
    src.hasMore = Boolean(filter)
    src.loaded = !filter
    src.error = null
  }
  if (!filter) {
    src.loading = false
    changed()
    return
  }
  src.loading = true
  try {
    // The old rows stay on screen until the new ones are complete.
    let rows: LogRow[] = []
    let hasMore = true
    do {
      const limit = target > KEEP_ABOVE ? Math.min(target - pageSkip(rows), RELOAD_CHUNK) : undefined
      const page = await api.page(root, filter, pageSkip(rows), limit)
      if (stale()) return
      const joined = joinPage(rows, page.commits.map(toRow(root)))
      // Nothing new (the log moved between two pages): asking again would bring the same.
      const grew = joined.length > rows.length
      rows = joined
      hasMore = page.hasMore && page.commits.length > 0
      if (!grew) break
    } while (hasMore && pageSkip(rows) < target)
    src.rows = rows
    src.hasMore = hasMore
    src.error = null
  } catch (error) {
    if (stale()) return
    src.rows = []
    src.hasMore = false
    src.error = errorMessage(error)
  }
  src.loaded = true
  src.loading = false
  changed()
}

/** Reloads the first page of every repository; `keep` leaves the old rows in place until the new ones arrive. */
export async function reloadLog(keep = false): Promise<void> {
  S.generation++
  if (!keep) {
    // Rows of the old filter go at once: the new merge waits for every repository.
    for (const repo of S.repos) {
      const src = sourceOf(repo.info.root)
      src.token++
      src.rows = []
      src.loaded = false
      src.loading = true
      src.hasMore = true
    }
    recompute()
    hooks.renderRows()
  }
  await Promise.all(S.repos.map((repo) => loadSource(repo.info.root, keep)))
}

let moreRunning = false

/** Fetches the next page of the repositories the merge waits for, and only those. True when it asked for anything. */
export async function loadMore(): Promise<boolean> {
  if (moreRunning) return false
  const targets = S.needs.map(sourceOf).filter((s) => s.loaded && !s.loading && s.hasMore)
  if (!targets.length) return false
  moreRunning = true
  await Promise.all(
    targets.map(async (src) => {
      const repo = repoOf(src.root)
      const filter = repo && filterOf(repo)
      const token = src.token
      const epoch = S.epoch
      if (!filter) return
      src.loading = true
      try {
        const page = await api.page(src.root, filter, pageSkip(src.rows))
        if (token !== src.token || epoch !== S.epoch) return
        src.rows = joinPage(src.rows, page.commits.map(toRow(src.root)))
        src.hasMore = page.hasMore && page.commits.length > 0
      } catch (error) {
        if (token !== src.token || epoch !== S.epoch) return
        src.hasMore = false
        src.moreError = errorMessage(error)
      } finally {
        if (token === src.token) src.loading = false
      }
    })
  )
  moreRunning = false
  recompute()
  problems()
  hooks.renderRows()
  return true
}

// ---------- Refs ----------

const refsTokens = new Map<string, number>()

async function loadRefs(root: string): Promise<void> {
  const repo = repoOf(root)
  if (!repo) return
  const token = (refsTokens.get(root) ?? 0) + 1
  const epoch = S.epoch
  refsTokens.set(root, token)
  try {
    const refs = await api.refs(root)
    if (refsTokens.get(root) !== token || epoch !== S.epoch) return
    repo.refs = refs
    repo.refsError = null
    repo.info = { ...repo.info, head: refs.head, operation: refs.operation }
  } catch (error) {
    if (refsTokens.get(root) !== token || epoch !== S.epoch) return
    repo.refsError = errorMessage(error)
  }
  hooks.renderTree()
  hooks.renderStatus()
  hooks.updateFilterBar()
  problems()
}

/** Drops chosen branches that no repository has any more (a deleted or renamed one would fail the log). True when it changed the filter. */
function pruneBranchFilter(): boolean {
  const chosen = S.filter.branches
  if (!chosen?.length || S.repos.some((r) => !r.refs)) return false
  const merged = mergedRefs()
  const known = new Set([...merged.locals, ...merged.remotes, ...merged.tags].map((r) => r.full))
  const keep = chosen.filter((b) => b === 'HEAD' || known.has(b))
  if (keep.length === chosen.length) return false
  const { branches: _dropped, ...rest } = S.filter
  S.filter = keep.length ? { ...rest, branches: keep } : rest
  hooks.updateFilterBar()
  hooks.renderTree()
  return true
}

/** Refreshes one repository after a change: its branches and its log, leaving the others, the scroll and the selection alone. */
export async function refreshRepo(root: string): Promise<void> {
  if (!repoOf(root)) return
  await loadRefs(root)
  if (pruneBranchFilter()) return reloadLog(true)
  await loadSource(root, true)
}

export const refreshRepos = (roots: string[]) => Promise.all([...new Set(roots)].map(refreshRepo)).then(() => undefined)

// ---------- Workspace ----------

interface Resolved {
  workspace: { id: string; name: string; path: string }
  repos: RepoInfo[]
  truncated: boolean
  skipped: SkippedRepo[]
  notes?: string[]
}

/** Adopts the resolved repositories. Returns whether it is the same workspace as before. */
function adopt(result: Resolved): boolean {
  const same = S.workspace?.id === result.workspace.id
  const roots = result.repos.map((r) => r.root)
  S.colors = assignColors(S.colors, roots)
  const labels = repoLabels(result.repos)
  const old = new Map(S.repos.map((r) => [r.info.root, r]))
  const fresh = roots.filter((root) => !old.has(root))
  S.repos = result.repos.map((info, i) => ({
    info,
    label: labels[i],
    color: S.colors.get(info.root)!,
    refs: same ? (old.get(info.root)?.refs ?? null) : null,
    refsError: null
  }))
  for (const root of [...S.sources.keys()]) if (!roots.includes(root)) S.sources.delete(root)
  S.workspace = result.workspace
  S.truncated = result.truncated
  S.skipped = result.skipped
  S.notes = result.notes ?? []
  S.loadError = null
  S.choices = []
  if (!same) {
    S.selected.clear()
    S.anchor = S.cursor = -1
    S.selectHead = true
    S.filter = (({ branches: _b, repos: _r, ...rest }) => rest)(S.filter)
    S.history = null
    S.sources.clear()
    document.title = `Git Log: ${result.workspace.name}`
  }
  for (const root of fresh) void api.watch(root).catch(() => undefined)
  hooks.reposChanged()
  return same
}

const choiceKey = (list: { id: string }[]) => list.map((c) => c.id).sort().join('|')
let docHistoryApplied = false

export async function start(): Promise<void> {
  // Every answer below is checked against this: a slower start() or refresh of a workspace we left must not be adopted.
  const mine = ++S.epoch
  const stale = () => mine !== S.epoch
  let input: { prefer?: string; workspace?: { id: string; path: string } } = {}
  let docHistory: { root: string; path: string } | null = null
  if (MODE === 'editor') {
    try {
      const doc = await orca.document!.get()
      if (stale()) return
      const content = JSON.parse(doc.content.text ?? '{}')
      if (typeof content.workspaceId === 'string' && typeof content.path === 'string') input = { workspace: { id: content.workspaceId, path: content.path } }
      if (content.history?.root && content.history?.path) docHistory = { root: String(content.history.root), path: String(content.history.path) }
    } catch {
      input = {}
    }
  }
  try {
    let result = await api.resolve(input)
    if (stale()) return
    if (!result.ok && result.choices?.length) {
      const saved = prefs.picked[choiceKey(result.choices)]
      if (saved && result.choices.some((c) => c.id === saved)) result = await api.resolve({ prefer: saved })
      if (stale()) return
    }
    if (!result.ok) {
      S.repos = []
      S.sources.clear()
      S.workspace = null
      S.choices = result.choices ?? []
      S.loadError = result.reason
      recompute()
      hooks.reposChanged()
      hooks.renderTree()
      hooks.renderStatus()
      hooks.renderRows()
      hooks.updateDetails()
      problems()
      return
    }
    const same = adopt(result)
    if (!docHistoryApplied && docHistory && result.repos.some((r) => r.root === docHistory!.root)) S.history = docHistory
    docHistoryApplied = true
    hooks.updateFilterBar()
    await Promise.all([...S.repos.map((r) => loadRefs(r.info.root)), reloadLog(same)])
    if (stale()) return
    if (pruneBranchFilter()) await reloadLog(true)
  } catch (error) {
    if (stale()) return
    S.loadError = errorMessage(error)
    hooks.renderEmpty()
  }
}

export function pickWorkspace(id: string): void {
  prefs.picked[choiceKey(S.choices)] = id
  savePrefs()
  void start()
}

let refreshing: Promise<void> | null = null

/** Re-reads every repository (the workspace may have gained or lost some) and reloads the log, keeping scroll and selection. */
export async function refreshAll(): Promise<void> {
  if (refreshing) return refreshing
  refreshing = (async () => {
    if (!S.workspace) return start()
    const epoch = S.epoch
    const result = await api.resolve({ workspace: { id: S.workspace.id, path: S.workspace.path } }).catch((error) => ({ ok: false as const, reason: errorMessage(error) }))
    if (epoch !== S.epoch) return
    if (!result.ok) {
      S.loadError = result.reason
      hooks.renderEmpty()
      return
    }
    adopt(result)
    await Promise.all(S.repos.map((r) => loadRefs(r.info.root)))
    if (epoch !== S.epoch) return
    pruneBranchFilter()
    await reloadLog(true)
  })().finally(() => (refreshing = null))
  return refreshing
}

const timers = new Map<string, ReturnType<typeof setTimeout>>()
/** Debounces `repo.changed` events: one refresh per repository. */
export function scheduleRepoRefresh(root: string, delay = 200): void {
  clearTimeout(timers.get(root))
  timers.set(root, setTimeout(() => void refreshRepo(root), delay))
}

let allTimer: ReturnType<typeof setTimeout> | undefined
export function scheduleRefreshAll(delay = 50): void {
  clearTimeout(allTimer)
  allTimer = setTimeout(() => void refreshAll(), delay)
}

/** Changes the log filter (empty values remove a key) and reloads. */
export function applyFilter(change: Partial<UiFilter>): void {
  const next: Record<string, unknown> = { ...S.filter, ...change }
  for (const key of Object.keys(next)) {
    const value = next[key]
    if (value === undefined || value === '' || value === false || (Array.isArray(value) && !value.length)) delete next[key]
  }
  S.filter = next as UiFilter
  hooks.updateFilterBar()
  hooks.renderTree()
  hooks.renderStatus()
  void reloadLog()
}

/** Shows the history of one file of a repository (null: the whole log again). */
export function setHistory(history: { root: string; path: string } | null): void {
  S.history = history
  hooks.updateFilterBar()
  void reloadLog()
}
