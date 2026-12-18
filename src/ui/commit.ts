// The Commit panel: changes of every repository of the workspace, a commit form, stashes.
import type { ActionResult, ChangedFile, ChangesResult, CommitInfo, FileChange, Head, RepoInfo, WorkspaceChoice, SkippedRepo } from '../shared/protocol.ts'
import { MAX_CHANGES } from '../shared/protocol.ts'
import { api, copyText, errorMessage, orca } from './api.ts'
import { openDiff } from './diff.ts'
import { pushedWarning } from './dialogs.ts'
import { append, h, icon } from './dom.ts'
import { showMenu, type MenuEntry } from './menu.ts'
import { pushFlow } from './push.ts'
import { checkedPaths, keepOnly, newCheckState, reconcile, setChecked } from './commit/checks.ts'
import { askStash, confirmFiles, progress, showOutcomes, type RepoOutcome } from './commit/dialogs.ts'
import { countLine, planCommit, type PlanRepo } from './commit/plan.ts'
import { createStashTab } from './commit/stashtab.ts'
import { buildRepoView, flatten, foldableIds, rowPaths, type RepoView, type Row } from './commit/tree.ts'
import { ChangeTree } from './commit/view.ts'

const PREFS_KEY = 'git-tools.commit.prefs'
const DRAFT_KEY = 'git-tools.commit.draft.'
const UNDO_MS = 60_000
const MIN_POLL_MS = 4000
const RESOLVE_EVERY_MS = 30_000

// ---------- State ----------

interface Prefs {
  /** Workspace chosen among same-named ones, keyed by the ids of those workspaces. */
  picked: Record<string, string>
}
const prefs: Prefs = (() => {
  try {
    return { picked: {}, ...JSON.parse(localStorage.getItem(PREFS_KEY) ?? '{}') }
  } catch {
    return { picked: {} }
  }
})()
const savePrefs = () => localStorage.setItem(PREFS_KEY, JSON.stringify(prefs))

let ws: { id: string; name: string; path: string } | null = null
let repos: RepoInfo[] = []
let truncatedRepos = false
let skippedRepos: SkippedRepo[] = []
let workerNotes: string[] = []
let choices: WorkspaceChoice[] = []
let loadError: string | null = null
let loaded = false

interface RepoData {
  changes: ChangesResult
  view: RepoView
}
const data = new Map<string, RepoData>()
const checks = newCheckState()
const expansion = new Map<string, boolean>()
/** The prepared merge message last offered per repository, to tell an untouched box from the person's own text. */
const preparedLast = new Map<string, string>()
/** The HEAD of every repository when Amend was ticked: the amend is sent with it, and Amend turns off when it moves. */
let amendHeads = new Map<string, Head>()
let amendNotice: string | null = null

let amend = false
let noVerify = false
let committing = false
let autoFilled = ''
let draftBeforeAmend = ''
let amendInfo: { root: string; info: CommitInfo } | null = null
let pollError: string | null = null

// ---------- Elements ----------

const app = document.getElementById('app')!
const bannerText = h('div', { class: 'text' })
const bannerActions = h('div', { class: 'banner-actions' })
const banner = h('div', { class: 'banner', role: 'status' }, bannerText, bannerActions, h('button', { class: 'tool', title: 'Dismiss', 'aria-label': 'Dismiss', onclick: () => hideBanner() }, icon('close')))
let bannerTimer: ReturnType<typeof setTimeout> | undefined

function showBanner(text: string, kind: 'success' | 'error' | 'info', actions: { label: string; run: () => void }[] = [], ms = 8000): void {
  clearTimeout(bannerTimer)
  banner.className = `banner show ${kind}`
  bannerText.textContent = text
  bannerActions.replaceChildren(...actions.map((a) => h('button', { class: 'link', onclick: () => (hideBanner(), a.run()) }, a.label)))
  if (ms > 0 && (kind !== 'error' || actions.length)) bannerTimer = setTimeout(hideBanner, actions.length ? Math.max(ms, UNDO_MS) : ms)
}
function hideBanner(): void {
  clearTimeout(bannerTimer)
  banner.className = 'banner'
}

const tabCommit = h('button', { class: 'ctab on', role: 'tab', 'aria-selected': 'true', onclick: () => setTab('commit') }, 'Commit')
const tabStash = h('button', { class: 'ctab', role: 'tab', 'aria-selected': 'false', onclick: () => setTab('stash') }, 'Stash')

const tool = (name: Parameters<typeof icon>[0], tip: string, run: () => void) =>
  h('button', { class: 'tool', title: tip, 'aria-label': tip, onclick: run }, icon(name))
const toolRefresh = tool('refresh', 'Refresh', () => void refresh({ force: true }))
const toolRollback = tool('reset', 'Rollback selected files…', () => void rollbackRows(null))
const toolStash = tool('stash', 'Stash…', () => void stashChanges())
const toolbar = h(
  'div',
  { class: 'toolbar ctoolbar' },
  toolRefresh,
  toolRollback,
  toolStash,
  h('span', { class: 'spacer' }),
  tool('expandAll', 'Expand all', () => foldAll(true)),
  tool('collapseAll', 'Collapse all', () => foldAll(false)),
  tool('branch', 'Open Log', () => void openLog())
)
const notice = h('div', { class: 'cnotice' })
const empty = h('div', { class: 'cempty' })
const tree = new ChangeTree({
  check: (rows, value) => checkRows(rows, value),
  fold: (row) => toggleFold(row),
  open: (row) => row.kind === 'file' && showDiffFor(row),
  menu: (x, y, rows) => rowMenu(x, y, rows),
  changed: () => (syncToolbar(), updateForm())
})
const treeBox = h('div', { class: 'ctree-box' }, tree.el, empty)

const message = h('textarea', { class: 'field cmsg', rows: 3, placeholder: 'Commit message', spellcheck: true, 'aria-label': 'Commit message' }) as HTMLTextAreaElement
const amendBox = h('input', { type: 'checkbox', class: 'amend', onchange: () => void setAmend(amendBox.checked) }) as HTMLInputElement
const hooksBadge = h('button', { class: 'hooks-off', hidden: true, title: 'Git hooks are skipped for the next commit. Click to run them again.', onclick: () => ((noVerify = false), updateForm()) }, 'Hooks skipped') as HTMLButtonElement
const amendLabel = h('label', { class: 'checkbox amend-label', title: 'Replace the last commit of one repository' }, amendBox, 'Amend')
const optionsButton = h('button', { class: 'tool', title: 'More options', 'aria-label': 'More options', onclick: (e: MouseEvent) => optionsMenu(e) }, icon('chevronDown'))
const countEl = h('div', { class: 'ccount muted' })
const warnBox = h('div', { class: 'cwarn' })
const commitButton = h('button', { class: 'btn primary btn-commit', onclick: () => void doCommit(false) }, 'Commit')
const pushButton = h('button', { class: 'btn btn-commit-push', onclick: () => void doCommit(true) }, 'Commit and Push…')
const form = h('div', { class: 'cform' }, message, h('div', { class: 'cform-opts' }, amendLabel, hooksBadge, optionsButton, h('span', { class: 'spacer' }), countEl), warnBox, h('div', { class: 'cform-buttons' }, commitButton, pushButton))
const commitPane = h('div', { class: 'cpane', role: 'tabpanel' }, toolbar, notice, treeBox, form)

const stashTab = createStashTab({
  repos: () => repos,
  banner: (text, kind) => showBanner(text, kind),
  changed: () => void refresh({ force: true }),
  showDiff: (root, hash, files, index) => void showDiff({ root, hash, files, index, working: false })
})
const stashPane = h('div', { class: 'cpane', role: 'tabpanel', hidden: true }, stashTab.el)

app.append(h('div', { class: 'ctabs', role: 'tablist' }, tabCommit, tabStash), banner, commitPane, stashPane)

let tab: 'commit' | 'stash' = 'commit'
function setTab(next: 'commit' | 'stash'): void {
  tab = next
  tabCommit.classList.toggle('on', next === 'commit')
  tabStash.classList.toggle('on', next === 'stash')
  tabCommit.setAttribute('aria-selected', String(next === 'commit'))
  tabStash.setAttribute('aria-selected', String(next === 'stash'))
  commitPane.hidden = next !== 'commit'
  stashPane.hidden = next !== 'stash'
  if (next === 'stash') void stashTab.refresh()
}

// ---------- Workspace ----------

const choiceKey = (list: WorkspaceChoice[]) => list.map((c) => c.id).sort().join('|')
let startToken = 0

async function start(): Promise<void> {
  const mine = ++startToken
  try {
    let result = await api.resolve()
    if (!result.ok && result.choices?.length) {
      const saved = prefs.picked[choiceKey(result.choices)]
      if (saved && result.choices.some((c) => c.id === saved)) result = await api.resolve({ prefer: saved })
    }
    if (mine !== startToken) return
    if (result.ok) {
      choices = []
      loadError = null
      setWorkspace(result.workspace, result.repos, result.truncated, result.skipped, result.notes)
    } else {
      choices = result.choices ?? []
      loadError = result.reason
      setWorkspace(null, [], false)
    }
  } catch (error) {
    if (mine !== startToken) return
    choices = []
    loadError = errorMessage(error)
    setWorkspace(null, [], false)
  }
  loaded = true
  render()
}

function setWorkspace(next: { id: string; name: string; path: string } | null, list: RepoInfo[], truncated: boolean, skipped: SkippedRepo[] = [], told: string[] = []): void {
  const changedWorkspace = ws?.id !== next?.id || ws?.path !== next?.path
  const roots = list.map((r) => r.root)
  if (changedWorkspace) {
    generation++
    data.clear()
    checks.repos.clear()
    expansion.clear()
    preparedLast.clear()
    amendHeads = new Map()
    amendNotice = null
    stashTab.reset()
    tree.selected.clear()
    tree.cursor = null
    amend = false
    amendBox.checked = false
    autoFilled = ''
    amendInfo = null
    warnBox.replaceChildren()
    pollError = null
    ws = next
    message.value = next ? (localStorage.getItem(DRAFT_KEY + next.path) ?? '') : ''
    fitMessage()
  }
  const known = new Set(repos.map((r) => r.root))
  repos = list
  truncatedRepos = truncated
  skippedRepos = skipped
  workerNotes = told
  for (const root of roots) if (!known.has(root)) void api.watch(root).catch(() => undefined)
  for (const root of [...data.keys()]) if (!roots.includes(root)) data.delete(root)
  keepOnly(checks, roots)
  if (next) void refresh({ force: true })
  if (changedWorkspace && tab === 'stash') void stashTab.refresh()
}

let lastResolve = Date.now()
async function reresolve(): Promise<void> {
  if (!ws) return
  lastResolve = Date.now()
  const current = ws
  try {
    const result = await api.resolve({ workspace: { id: current.id, path: current.path } })
    if (!result.ok || ws !== current) return
    // Recovery may have had to wait: its note comes later than the repositories.
    workerNotes = result.notes ?? []
    renderNotice()
    const sig = (l: RepoInfo[]) => l.map((r) => `${r.root}\n${r.name}`).join('\n')
    if (sig(result.repos) !== sig(repos)) {
      setWorkspace(result.workspace, result.repos, result.truncated, result.skipped, result.notes)
      render()
    }
  } catch {
    // The next poll tries again.
  }
}

// ---------- Refresh and polling ----------

let generation = 0
/** Results of refreshes that started before this are stale (an action changed things since). */
let minGeneration = 0
let appliedGeneration = 0
let inflight: Promise<void> | null = null
let again = false
let lastTook = 0
let pollTimer: ReturnType<typeof setTimeout> | undefined

function refresh(options: { force?: boolean } = {}): Promise<void> {
  if (options.force) minGeneration = ++generation
  if (inflight) {
    again = true
    return inflight
  }
  inflight = (async () => {
    do {
      again = false
      await refreshOnce()
    } while (again)
  })().finally(() => {
    inflight = null
    schedulePoll()
  })
  return inflight
}

async function refreshOnce(): Promise<void> {
  if (!ws) return
  if (Date.now() - lastResolve > RESOLVE_EVERY_MS) await reresolve()
  const mine = ++generation
  const forWorkspace = ws
  const list = repos
  const started = performance.now()
  const results = await Promise.all(
    list.map(async (repo) => {
      try {
        return { repo, changes: await api.changes(repo.root), error: null as string | null }
      } catch (error) {
        return { repo, changes: null, error: errorMessage(error) }
      }
    })
  )
  lastTook = performance.now() - started
  // Out of date: another workspace, or an action finished while this was reading, or a newer result is in.
  if (ws !== forWorkspace || mine < minGeneration || mine < appliedGeneration) {
    again = again || (ws === forWorkspace && mine < minGeneration)
    return
  }
  appliedGeneration = mine
  let changed = false
  const errors: string[] = []
  for (const { repo, changes, error } of results) {
    if (!changes) {
      errors.push(`${repo.name}: ${error}`)
      continue
    }
    const previous = data.get(repo.root)
    if (previous && previous.changes.stamp === changes.stamp) continue
    reconcile(checks, repo.root, changes.files)
    data.set(repo.root, { changes, view: buildRepoView(repo.root, repo.name, changes) })
    changed = true
  }
  const error = errors.join('\n') || null
  const errorChanged = error !== pollError
  pollError = error
  if (changed) {
    rebuildRows()
  }
  if (changed || errorChanged || !hadFirst) {
    hadFirst = true
    renderNotice()
    updateForm()
    renderEmpty()
  }
  if (guardAmend()) return
  if (amend) void ensureAmendInfo(amendCandidate(planRepos()), true)
  void syncOperations(forWorkspace)
}
let hadFirst = false

function schedulePoll(): void {
  clearTimeout(pollTimer)
  if (document.hidden) return
  pollTimer = setTimeout(() => void refresh(), Math.max(MIN_POLL_MS, lastTook * 10))
}

let lastFocusRefresh = 0
function refreshSoon(): void {
  if (Date.now() - lastFocusRefresh < 500) return
  lastFocusRefresh = Date.now()
  void refresh({ force: true })
  if (ws) void reresolve()
  if (tab === 'stash') void stashTab.refresh()
}

// ---------- Rows ----------

const views = (): RepoView[] => repos.map((r) => data.get(r.root)?.view).filter((v): v is RepoView => Boolean(v) && v!.changes.files.length > 0)
const showRepos = () => repos.length > 1

function rebuildRows(): void {
  tree.setRows(flatten({ views: views(), checks, expansion, showRepos: showRepos() }))
  syncToolbar()
}

function renderEmpty(): void {
  let text: string | null = null
  if (!loaded) text = 'Loading…'
  else if (!ws) text = loadError ?? 'No workspace.'
  else if (!repos.length) text = 'There is no git repository in this workspace.'
  else if (!hadFirst) text = 'Loading changes…'
  else if (!tree.rows.length) text = pollError && !data.size ? pollError : 'No changes. Everything is committed.'
  empty.hidden = text === null
  tree.el.hidden = text !== null
  if (text === null) return
  empty.replaceChildren()
  append(empty, [
    h('div', null, text),
    !ws && choices.length
      ? h(
          'div',
          { class: 'choices' },
          ...choices.map((c) =>
            h('button', { class: 'choice', title: c.path, onclick: () => (prefs.picked[choiceKey(choices)] = c.id, savePrefs(), void start()) }, h('span', { class: 'choice-path' }, c.path), c.branch ? h('span', { class: 'choice-branch' }, c.branch) : '')
          )
        )
      : null,
    !ws && !choices.length && loaded ? h('button', { class: 'btn', onclick: () => void start() }, 'Retry') : null
  ])
}

function render(): void {
  rebuildRows()
  renderNotice()
  updateForm()
  renderEmpty()
}

function renderNotice(): void {
  const lines: HTMLElement[] = []
  for (const repo of repos) {
    const d = data.get(repo.root)
    if (!d) continue
    const op = d.changes.operation
    const prefix = showRepos() ? `${repo.name}: ` : ''
    if (op === 'rebase') lines.push(h('div', { class: 'cnote warn' }, icon('warning'), h('span', null, `${prefix}A rebase is in progress. Commit is disabled until it is finished or aborted.`)))
    else if (op) lines.push(h('div', { class: 'cnote info' }, icon('merge'), h('span', null, `${prefix}A ${op} is in progress. Commit all its changes together to finish it.`)))
    if (d.changes.truncated) lines.push(h('div', { class: 'cnote warn' }, icon('warning'), h('span', null, `${prefix}Only the first ${MAX_CHANGES} changes are listed; more files changed.`)))
  }
  if (amendNotice) lines.push(h('div', { class: 'cnote warn' }, icon('warning'), h('span', null, amendNotice)))
  for (const note of workerNotes) lines.push(h('div', { class: 'cnote info' }, icon('warning'), h('span', null, note)))
  for (const repo of skippedRepos) lines.push(h('div', { class: 'cnote info' }, icon('warning'), h('span', null, `${repo.rel} was left out: ${repo.reason}.`)))
  if (truncatedRepos) lines.push(h('div', { class: 'cnote info' }, icon('warning'), h('span', null, 'The workspace has more repositories than are shown.')))
  if (pollError) lines.push(h('div', { class: 'cnote warn' }, icon('warning'), h('span', null, `Cannot read changes: ${pollError}`)))
  notice.replaceChildren(...lines)
  notice.hidden = !lines.length
}

function syncToolbar(): void {
  const hasSelection = collectRows(tree.selectedRows()).some((g) => g.files.some((f) => isTracked(f)))
  const anyChecked = [...data.values()].some((d) => checkedPaths(checks, d.view.root, d.changes.files.filter(isTracked)).length > 0)
  const ok = hasSelection || (tree.selected.size === 0 && anyChecked)
  ;(toolRollback as HTMLButtonElement).disabled = !ok
  ;(toolStash as HTMLButtonElement).disabled = ![...data.values()].some((d) => d.changes.files.length > 0)
}

const isTracked = (f: ChangedFile) => f.status !== '?' && f.status !== 'U'

function toggleFold(row: Row): void {
  if (row.kind === 'file') return
  expansion.set(row.id, !row.expanded)
  rebuildRows()
}

function foldAll(open: boolean): void {
  for (const id of foldableIds(views(), showRepos())) expansion.set(id, open)
  rebuildRows()
}

function checkRows(rows: Row[], value: boolean): void {
  for (const row of rows) {
    const view = data.get(row.root)?.view
    for (const part of rowPaths(view, row, value)) setChecked(checks, part.root, part.paths, value)
  }
  rebuildRows()
  updateForm()
}

// ---------- Files of rows ----------

interface RepoFiles {
  root: string
  name: string
  files: ChangedFile[]
}

/** Every file under the rows, per repository, each once. */
function collectRows(rows: Row[]): RepoFiles[] {
  const out = new Map<string, Map<string, ChangedFile>>()
  for (const row of rows) {
    const d = data.get(row.root)
    if (!d) continue
    const byPath = new Map(d.changes.files.map((f) => [f.path, f]))
    // A repository row stands for its tracked and unversioned files; conflicts are only reachable by their own rows.
    const parts = row.kind === 'group' && row.group === 'conflicts' ? [{ root: row.root, paths: d.changes.files.filter((f) => f.status === 'U').map((f) => f.path) }] : rowPaths(d.view, row)
    for (const part of parts) {
      const into = out.get(part.root) ?? new Map<string, ChangedFile>()
      for (const p of part.paths) {
        const f = byPath.get(p)
        if (f) into.set(p, f)
      }
      out.set(part.root, into)
    }
  }
  return [...out].map(([root, files]) => ({ root, name: repos.find((r) => r.root === root)?.name ?? root, files: [...files.values()] })).filter((g) => g.files.length)
}

function checkedFiles(): RepoFiles[] {
  return repos
    .map((r) => {
      const d = data.get(r.root)
      if (!d) return null
      const set = new Set(checkedPaths(checks, r.root, d.changes.files))
      return { root: r.root, name: r.name, files: d.changes.files.filter((f) => set.has(f.path)) }
    })
    .filter((g): g is RepoFiles => Boolean(g) && g!.files.length > 0)
}

// ---------- Diff, file menu ----------

async function showDiff(request: { root: string; hash: string; files: FileChange[]; index: number; working: boolean }): Promise<void> {
  try {
    const result = await api.openDiffTab({ root: request.root, hash: request.hash, files: request.files, index: request.index, ...(request.working ? { working: true } : {}), ...(ws ? { workspaceId: ws.id } : {}) })
    if (result.ok) return
  } catch {
    // Fall back to the viewer inside the panel.
  }
  openDiff({ root: request.root, hash: request.hash, files: request.files, index: request.index, working: request.working })
}

function showDiffFor(row: Extract<Row, { kind: 'file' }>): void {
  const d = data.get(row.root)
  if (!d) return
  const list = d.view.groups.flatMap((g) => g.files)
  const files: FileChange[] = list.map((f) => ({ status: f.status === '?' ? 'A' : f.status, path: f.path, ...(f.oldPath ? { oldPath: f.oldPath } : {}) }))
  const index = Math.max(0, list.findIndex((f) => f.path === row.file.path))
  void showDiff({ root: row.root, hash: d.changes.head.hash ?? '0'.repeat(40), files, index, working: true })
}

async function reportResult(promise: Promise<{ ok: boolean; reason?: string }>): Promise<void> {
  try {
    const result = await promise
    if (!result.ok) showBanner(result.reason ?? 'That did not work.', 'error')
  } catch (error) {
    showBanner(errorMessage(error), 'error')
  }
}

function rowMenu(x: number, y: number, rows: Row[]): void {
  const groups = collectRows(rows)
  const files = groups.flatMap((g) => g.files)
  const tracked = files.filter(isTracked)
  const unversioned = files.filter((f) => f.status === '?')
  const single = rows.length === 1 && rows[0].kind === 'file' ? rows[0] : null
  const entries: MenuEntry[] = []
  if (single) {
    const f = single.file
    entries.push(
      { label: 'Show Diff', icon: 'details', shortcut: 'Enter', run: () => showDiffFor(single) },
      { label: 'Open File', icon: 'external', disabled: f.status === 'D', hint: 'The file is deleted', run: () => void reportResult(api.openFile(single.root, f.path)) },
      { label: 'Show History', icon: 'locate', disabled: f.status === '?' || f.status === 'A', hint: 'The file has no history yet', run: () => void reportResult(api.openTab(ws?.id, { root: single.root, path: f.oldPath ?? f.path })) },
      'separator'
    )
  } else if (rows.length === 1) {
    const row = rows[0]
    if (row.kind !== 'file') entries.push({ label: row.expanded ? 'Collapse' : 'Expand', run: () => toggleFold(row) }, 'separator')
  }
  if (tracked.length) entries.push({ label: tracked.length > 1 ? `Rollback ${tracked.length} Files…` : 'Rollback…', icon: 'reset', run: () => void rollbackRows(rows) })
  if (unversioned.length) entries.push({ label: unversioned.length > 1 ? `Delete ${unversioned.length} Files…` : 'Delete…', icon: 'trash', run: () => void deleteRows(rows) })
  if (single) {
    entries.push('separator', {
      label: 'Copy Path',
      icon: 'copy',
      run: () => showBanner(copyText(`${single.root.replace(/\/$/, '')}/${single.file.path}`) ? 'Path copied.' : 'Could not copy the path.', 'info', [], 2000)
    })
  }
  if (!entries.length) return
  showMenu(x, y, entries, tree.el)
}

async function openLog(): Promise<void> {
  await reportResult(api.openTab(ws?.id))
}

// ---------- Rollback, delete, stash ----------

/** Runs `action` in each repository one after another; failures do not stop the rest. */
async function eachRepo(
  groups: { root: string; name: string }[],
  text: string,
  make: (root: string) => Parameters<typeof api.run>[1]
): Promise<{ name: string; result: ActionResult }[]> {
  const bar = progress(text)
  const out: { name: string; result: ActionResult }[] = []
  try {
    for (const g of groups) {
      bar.set(groups.length > 1 ? `${text} (${g.name})` : text)
      let result: ActionResult
      try {
        result = await api.run(g.root, make(g.root))
      } catch (error) {
        result = { ok: false, message: errorMessage(error) }
      }
      out.push({ name: g.name, result })
    }
  } finally {
    bar.close()
  }
  return out
}

function undoAction(at: typeof ws, backups: { root: string; name: string; id: string }[]): { label: string; run: () => void } {
  return {
    label: 'Undo',
    run: () =>
      void (async () => {
        const outcomes: RepoOutcome[] = []
        for (const b of backups) {
          let result: ActionResult
          try {
            result = await api.run(b.root, { kind: 'restoreBackup', id: b.id })
          } catch (error) {
            result = { ok: false, message: errorMessage(error) }
          }
          outcomes.push({ name: b.name, ok: result.ok, message: result.message })
        }
        if (ws === at) await refresh({ force: true })
        if (outcomes.every((o) => o.ok)) showBanner('Restored the files.', 'success')
        else void showOutcomes('Undo failed', outcomes)
      })()
  }
}

async function finishDestructive(at: typeof ws, done: { name: string; result: ActionResult }[], roots: string[], verb: string): Promise<void> {
  const failed = done.filter((d) => !d.result.ok)
  const backups = done.flatMap((d, i) => (d.result.backup ? [{ root: roots[i], name: d.name, id: d.result.backup }] : []))
  if (failed.length) void showOutcomes(`${verb} failed`, done.map((d) => ({ name: d.name, ok: d.result.ok, message: d.result.message })))
  if (!failed.length || backups.length) {
    const text = done.filter((d) => d.result.ok).map((d) => (done.length > 1 ? `${d.name}: ${d.result.message}` : d.result.message)).join('\n')
    const warn = done.filter((d) => d.result.warning).map((d) => d.result.warning).join('\n')
    showBanner(`${text || `${verb} stopped half way.`} A copy was kept.${warn ? `\n${warn}` : ''}`, failed.length || warn ? 'info' : 'success', backups.length ? [undoAction(at, backups)] : [], UNDO_MS)
  }
  if (ws === at) await refresh({ force: true })
}

async function rollbackRows(rows: Row[] | null): Promise<void> {
  const at = ws
  const source = rows ?? (tree.selected.size ? tree.selectedRows() : null)
  const groups = (source ? collectRows(source) : checkedFiles())
    .map((g) => ({ ...g, files: g.files.filter(isTracked) }))
    .filter((g) => g.files.length)
  if (!groups.length) return showBanner('There are no tracked changes to roll back in the selection.', 'info')
  const hasAdded = groups.some((g) => g.files.some((f) => f.status === 'A'))
  const ok = await confirmFiles(
    'Rollback',
    'Discard the changes of these files and restore them to HEAD?',
    groups.map((g) => ({ name: g.name, paths: g.files.map((f) => f.path) })),
    'Rollback',
    [`A copy of the files is kept: right after, the message offers Undo.${hasAdded ? ' Added files stay on disk as unversioned files.' : ''}`]
  )
  if (!ok) return
  const done = await eachRepo(groups, 'Rolling back…', (root) => ({ kind: 'rollback', paths: groups.find((g) => g.root === root)!.files.map((f) => f.path) }))
  await finishDestructive(at, done, groups.map((g) => g.root), 'Rollback')
}

async function deleteRows(rows: Row[]): Promise<void> {
  const at = ws
  const groups = collectRows(rows).map((g) => ({ ...g, files: g.files.filter((f) => f.status === '?') })).filter((g) => g.files.length)
  if (!groups.length) return
  const ok = await confirmFiles('Delete Unversioned Files', 'Delete these files from the disk?', groups.map((g) => ({ name: g.name, paths: g.files.map((f) => f.path) })), 'Delete', [
    'They are not in git, so a copy is kept: right after, the message offers Undo.'
  ])
  if (!ok) return
  const done = await eachRepo(groups, 'Deleting…', (root) => ({ kind: 'deleteUntracked', paths: groups.find((g) => g.root === root)!.files.map((f) => f.path) }))
  await finishDestructive(at, done, groups.map((g) => g.root), 'Delete')
}

async function stashChanges(): Promise<void> {
  const at = ws
  const all = [...data.values()].map((d) => ({ root: d.view.root, name: repos.find((r) => r.root === d.view.root)?.name ?? d.view.root, files: d.changes.files.filter((f) => f.status !== 'U') }))
  const allCount = all.reduce((n, g) => n + g.files.length, 0)
  const checked = checkedFiles()
  const choice = await askStash(checked.reduce((n, g) => n + g.files.length, 0), allCount)
  if (!choice) return
  const targets = choice.scope === 'checked' ? checked : all.filter((g) => g.files.length)
  if (!targets.length) return showBanner('There is nothing to stash.', 'info')
  const done = await eachRepo(targets, 'Stashing…', (root) => ({
    kind: 'stash',
    message: choice.message,
    includeUntracked: choice.includeUntracked,
    ...(choice.scope === 'checked' ? { paths: targets.find((t) => t.root === root)!.files.map((f) => f.path) } : {})
  }))
  const failed = done.filter((d) => !d.result.ok)
  if (failed.length) void showOutcomes('Stash failed', done.map((d) => ({ name: d.name, ok: d.result.ok, message: d.result.message })))
  else showBanner(done.map((d) => (done.length > 1 ? `${d.name}: ${d.result.message}` : d.result.message)).join('\n'), 'success')
  if (ws === at) {
    await refresh({ force: true })
    if (tab === 'stash') void stashTab.refresh()
  }
}

// ---------- Commit form ----------

function fitMessage(): void {
  message.style.height = 'auto'
  message.style.height = `${Math.min(message.scrollHeight + 2, 180)}px`
}

message.addEventListener('input', () => {
  fitMessage()
  if (!amend) saveDraft()
  updateForm()
})
message.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
    event.preventDefault()
    void doCommit(false)
  }
})

function optionsMenu(event: MouseEvent): void {
  const box = (event.currentTarget as HTMLElement).getBoundingClientRect()
  showMenu(box.left, box.bottom + 2, [{ label: `${noVerify ? '✓ ' : ''}Skip git hooks`, run: () => (noVerify = !noVerify, updateForm()) }], optionsButton)
}

function planRepos(): PlanRepo[] {
  return repos.flatMap((r) => {
    const d = data.get(r.root)
    if (!d) return []
    const tracked = d.changes.files.filter(isTracked)
    const set = new Set(checkedPaths(checks, r.root, d.changes.files))
    return [
      {
        root: r.root,
        name: r.name,
        // An amend is sent with the HEAD it started from, not with whatever HEAD is by now.
        head: (amend && amendHeads.get(r.root)) || d.changes.head,
        operation: d.changes.operation,
        tracked: tracked.length,
        trackedChecked: tracked.filter((f) => set.has(f.path)).length,
        conflicts: d.changes.files.filter((f) => f.status === 'U').length,
        checked: d.changes.files.filter((f) => set.has(f.path)).map((f) => f.path)
      }
    ]
  })
}

/** The repository to amend when no file is checked: the one under the cursor, else the only one. */
function amendCandidate(list: PlanRepo[]): string | null {
  const withFiles = list.filter((r) => r.checked.length)
  if (withFiles.length === 1) return withFiles[0].root
  const cursor = tree.cursorRow()
  if (cursor && list.some((r) => r.root === cursor.root)) return cursor.root
  return list.length === 1 ? list[0].root : null
}

function currentPlan() {
  const list = planRepos()
  return { list, plan: planCommit(list, message.value, amend, amendCandidate(list)) }
}

const saveDraft = () => {
  if (!ws) return
  if (message.value) localStorage.setItem(DRAFT_KEY + ws.path, message.value)
  else localStorage.removeItem(DRAFT_KEY + ws.path)
}

/**
 * Amend rewrites the last commit; when that commit is not the one it was ticked on (someone committed since),
 * it turns itself off. The text stays. Returns true when it did.
 */
function guardAmend(): boolean {
  if (!amend || committing) return false
  const root = amendCandidate(planRepos())
  const was = root ? amendHeads.get(root) : undefined
  const now = root ? data.get(root)?.changes.head : undefined
  if (!root || !was || !now || (was.hash === now.hash && was.branch === now.branch)) return false
  const name = repos.find((r) => r.root === root)?.name ?? root
  turnOffAmend(`Amend was turned off: ${name} has a new commit since you ticked it${was.hash && now.hash ? ` (${was.hash.slice(0, 7)} → ${now.hash.slice(0, 7)})` : ''}, and amending would replace it. Your text is kept; tick Amend again to amend the new last commit.`)
  return true
}

function turnOffAmend(reason: string | null): void {
  amend = false
  amendBox.checked = false
  if (autoFilled && message.value === autoFilled) message.value = draftBeforeAmend
  autoFilled = ''
  amendInfo = null
  amendHeads = new Map()
  warnBox.replaceChildren()
  amendNotice = reason
  saveDraft()
  fitMessage()
  renderNotice()
  updateForm()
}

function updateForm(): void {
  const { list, plan } = currentPlan()
  countEl.textContent = countLine(list)
  const reason = committing ? 'A commit is running.' : plan.ok ? null : plan.reason
  for (const [button, text] of [[commitButton, 'Commit'], [pushButton, 'Commit and Push…']] as const) {
    button.classList.toggle('off', reason !== null)
    button.setAttribute('aria-disabled', String(reason !== null))
    button.title = reason ?? (plan.ok ? `${amend ? 'Amend' : 'Commit'} ${plan.targets.length > 1 ? `in ${plan.targets.length} repositories` : plan.targets[0] && showRepos() ? `in ${plan.targets[0].name}` : ''}${button === commitButton ? ' (Ctrl+Enter)' : ' and then push'}`.replace(/\s+/g, ' ') : text)
  }
  commitButton.textContent = amend ? 'Amend Commit' : 'Commit'
  amendBox.disabled = committing
  message.readOnly = committing
  hooksBadge.hidden = !noVerify
  if (amend) void ensureAmendInfo(plan.ok ? plan.targets[0]?.root : amendCandidate(list))
}

/** What the last commit and the remotes say: read fresh, because a push elsewhere changes `pushed` without moving HEAD. */
async function ensureAmendInfo(root: string | null | undefined, fresh = false): Promise<void> {
  if (!root || (!fresh && amendInfo?.root === root && amendInfo.info.head.hash === (data.get(root)?.changes.head.hash ?? null))) return
  const at = ws
  let info: CommitInfo
  try {
    info = await api.commitInfo(root)
  } catch {
    return
  }
  if (!info || !amend || ws !== at) return
  const was = amendInfo
  amendInfo = { root, info }
  // Fill the message unless the person has written their own.
  if (!was || was.root !== root || was.info.head.hash !== info.head.hash) {
    if (!message.value.trim() || message.value === autoFilled || (was && message.value === was.info.lastMessage)) {
      message.value = info.lastMessage.replace(/\s+$/, '')
      autoFilled = message.value
      fitMessage()
    }
  }
  warnBox.replaceChildren(...(info.pushed.length ? [pushedWarning(info.pushed)] : []))
  if (!was) updateForm()
}

async function setAmend(on: boolean): Promise<void> {
  if (on) {
    amend = true
    amendNotice = null
    draftBeforeAmend = message.value
    autoFilled = ''
    amendInfo = null
    amendHeads = new Map(repos.flatMap((r) => (data.get(r.root) ? [[r.root, { ...data.get(r.root)!.changes.head }] as [string, Head]] : [])))
    renderNotice()
    updateForm()
    return
  }
  turnOffAmend(null)
}

/** A merge, cherry-pick or revert in progress: git prepared a message; offer it when the box is empty or still holds the last offer. */
async function syncOperations(at: typeof ws): Promise<void> {
  for (const repo of repos) {
    const op = data.get(repo.root)?.changes.operation
    if (!op || op === 'rebase') {
      preparedLast.delete(repo.root)
      continue
    }
    let info: CommitInfo
    try {
      info = await api.commitInfo(repo.root)
    } catch {
      continue
    }
    if (ws !== at || amend) return
    const prepared = info.preparedMessage?.replace(/\s+$/, '')
    const last = preparedLast.get(repo.root)
    if (!prepared || prepared === last) continue
    if (!message.value.trim() || message.value === last) {
      message.value = prepared
      preparedLast.set(repo.root, prepared)
      fitMessage()
      saveDraft()
      updateForm()
    }
  }
}

async function doCommit(thenPush: boolean): Promise<void> {
  if (committing) return
  // Everything from here on belongs to this workspace, even if the panel moves to another while git works.
  const at = ws
  const reposAtStart = repos
  if (guardAmend()) return
  const { plan } = currentPlan()
  if (!plan.ok || !at) {
    message.focus()
    return
  }
  committing = true
  updateForm()
  let cancelled = false
  let cancelJob: (() => void) | null = null
  const bar = progress('Committing…', () => {
    cancelled = true
    cancelJob?.()
  })
  const text = message.value.replace(/\s+$/, '')
  const skipHooks = noVerify
  const outcomes: (RepoOutcome & { root: string; commit?: string })[] = []
  const warned: string[] = []
  try {
    for (const target of plan.targets) {
      if (cancelled) {
        outcomes.push({ root: target.root, name: target.name, ok: false, message: 'Cancelled.' })
        continue
      }
      bar.set(plan.targets.length > 1 ? `Committing in ${target.name}…` : 'Committing…')
      let result: ActionResult
      try {
        result = await api.run(
          target.root,
          { kind: 'commit', paths: target.paths, message: text, ...(target.amend ? { amend: true } : {}), ...(skipHooks ? { noVerify: true } : {}) },
          target.expect,
          (cancel) => (cancelJob = cancel)
        )
      } catch (error) {
        result = { ok: false, message: errorMessage(error) }
      }
      if (result.ok && result.warning) warned.push(`${target.name}: ${result.warning}`)
      outcomes.push({ root: target.root, name: target.name, ok: result.ok, message: result.message, commit: result.commit })
    }
  } finally {
    bar.close()
  }
  const allOk = outcomes.every((o) => o.ok)
  // Not the object: coming back to the workspace makes a new one.
  const here = ws?.id === at.id && ws.path === at.path
  if (allOk) {
    // The draft belongs to the workspace the commit was made in.
    if (!here || message.value.replace(/\s+$/, '') === text) localStorage.removeItem(DRAFT_KEY + at.path)
    if (here && message.value.replace(/\s+$/, '') === text) {
      message.value = ''
      fitMessage()
    }
    if (here && skipHooks) noVerify = false
    if (here && amend) {
      amend = false
      amendBox.checked = false
      amendInfo = null
      amendHeads = new Map()
      autoFilled = ''
      warnBox.replaceChildren()
    }
  }
  committing = false
  // Also in another workspace: the form there was locked too.
  updateForm()
  if (here) {
    await refresh({ force: true })
    updateForm()
  }
  const done = outcomes.filter((o) => o.ok)
  if (allOk) {
    const warnings = warned.join('\n')
    showBanner(outcomes.map((o) => (outcomes.length > 1 ? `${o.name}: ${o.message}` : o.message)).join('\n') + (warnings ? `\n${warnings}` : ''), warnings ? 'info' : 'success', [], warnings ? 0 : 8000)
  } else {
    showBanner(`${done.length ? `Committed in ${done.map((o) => o.name).join(', ')}. ` : ''}Failed in ${outcomes.filter((o) => !o.ok).map((o) => o.name).join(', ')}. The message and checks are kept.`, 'error')
    await showOutcomes('Commit', outcomes)
  }
  if (thenPush && done.length) {
    const summary = await pushFlow(done.map((o) => reposAtStart.find((r) => r.root === o.root)).filter((r): r is RepoInfo => Boolean(r)))
    if (summary) showBanner(summary.message, summary.ok ? (summary.warned ? 'info' : 'success') : 'error', [], summary.warned ? 0 : 8000)
    if (ws === at) await refresh({ force: true })
  }
}

// ---------- Events ----------

orca.plugin.on('repo.changed', ({ root }: { root: string }) => {
  if (!repos.some((r) => r.root === root)) return
  clearTimeout(changeTimer)
  changeTimer = setTimeout(() => {
    void refresh({ force: true })
    if (tab === 'stash') void stashTab.refresh()
  }, 150)
})
let changeTimer: ReturnType<typeof setTimeout> | undefined

let lastContext: string | null = null
orca.on('workspace.changed', ({ context }: { context: { branch: string; displayName: string } | null }) => {
  const key = context ? `${context.displayName}\n${context.branch}` : ''
  const first = lastContext === null
  if (key === lastContext) return
  lastContext = key
  if (!first) void start()
})

addEventListener('focus', refreshSoon)
document.addEventListener('visibilitychange', () => {
  if (document.hidden) clearTimeout(pollTimer)
  else refreshSoon()
})

render()
void start()
