// The Git Log page (panel and editor tab): layout and wiring. The work lives in the log*.ts modules.
import { api, errorMessage, orca } from './api.ts'
import { bannerEl, problemsEl, showBanner } from './banner.ts'
import { h, icon } from './dom.ts'
import { createFilterBar } from './filters.ts'
import { applyFilter, refreshAll, scheduleRefreshAll, scheduleRepoRefresh, setHistory, start, problems } from './logload.ts'
import { detailsPane, updateDetails } from './logdetails.ts'
import { branchesPane, renderTree } from './logtree.ts'
import { captureScroll, logPane, renderEmpty, renderRows, selectOnly, viewport } from './logrows.ts'
import { MODE, S, hooks, mergedRefs, multi, prefs, repoOf, savePrefs } from './logstate.ts'
import { fetchButton, pullButton, pushButton, renderStatus, statusChip } from './logtoolbar.ts'

const app = document.getElementById('app')!

// ---------- Toolbar ----------

const searchInput = h('input', { placeholder: 'Text or hash', spellcheck: false, 'aria-label': 'Filter by text or hash' }) as HTMLInputElement
const regexToggle = h('button', { class: `toggle${prefs.regex ? ' on' : ''}`, title: 'Regex' }, '.*')
const caseToggle = h('button', { class: `toggle${prefs.matchCase ? ' on' : ''}`, title: 'Match case' }, 'Cc')
const treeToggle = h('button', { class: 'tool', title: 'Show branches' }, icon('tree'))
const detailsToggle = h('button', { class: 'tool', title: 'Show details' }, icon('details'))
const refreshButton = h('button', { class: 'tool', title: 'Refresh' }, icon('refresh'))
const tabButton = h('button', { class: 'tool', title: 'Open Git Log in an editor tab' }, icon('external'))
const historyChip = h('span', { class: 'chip', hidden: true })

const filterBar = createFilterBar({
  get filter() {
    return S.filter
  },
  get refs() {
    return S.repos.some((r) => r.refs) ? mergedRefs() : null
  },
  get repos() {
    return S.repos
  },
  apply: (change) => applyFilter(change)
})

function renderHistoryChip(): void {
  const history = S.history
  historyChip.hidden = !history
  if (!history) return
  const repo = repoOf(history.root)
  historyChip.replaceChildren(
    h('span', { class: 'chip-text', title: `${history.path}${multi() && repo ? ` (${repo.label})` : ''}` }, `History: ${history.path}`),
    h('button', { class: 'chip-close', title: 'Show the whole log again', 'aria-label': 'Remove the history filter', onclick: () => setHistory(null) }, icon('close'))
  )
}

const toolbar = h(
  'div',
  { class: 'toolbar' },
  treeToggle,
  h('label', { class: 'search' }, icon('search'), searchInput, regexToggle, caseToggle),
  ...filterBar.elements,
  historyChip,
  h('div', { class: 'spacer' }),
  statusChip,
  fetchButton,
  pullButton,
  pushButton,
  refreshButton,
  detailsToggle,
  MODE === 'panel' ? tabButton : null
)

const branchesSplit = h('div', { class: 'splitter' })
const detailsSplit = h('div', { class: 'splitter details-split' })
const center = h('div', { class: 'main center' }, logPane, detailsSplit, detailsPane)
app.append(toolbar, bannerEl, problemsEl, h('div', { class: 'main' }, branchesPane, branchesSplit, center))

function applyLayout(): void {
  branchesPane.style.display = branchesSplit.style.display = prefs.branches ? '' : 'none'
  detailsPane.style.display = detailsSplit.style.display = prefs.details ? '' : 'none'
  treeToggle.classList.toggle('on', prefs.branches)
  detailsToggle.classList.toggle('on', prefs.details)
  app.style.setProperty('--branches-w', `${prefs.branchesWidth}px`)
  app.style.setProperty('--details-w', `${prefs.detailsWidth}px`)
  app.style.setProperty('--details-h', `${prefs.detailsHeight}px`)
}

new ResizeObserver(() => {
  app.classList.toggle('narrow', app.clientWidth < 640)
  renderRows()
}).observe(app)

function dragSplitter(splitter: HTMLElement, onMove: (dx: number, dy: number, start: typeof prefs) => void): void {
  splitter.addEventListener('mousedown', (event) => {
    event.preventDefault()
    const begin = { ...prefs }
    const move = (e: MouseEvent) => {
      onMove(e.clientX - event.clientX, e.clientY - event.clientY, begin)
      applyLayout()
    }
    const up = () => {
      removeEventListener('mousemove', move)
      removeEventListener('mouseup', up)
      savePrefs()
    }
    addEventListener('mousemove', move)
    addEventListener('mouseup', up)
  })
}

const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v))
dragSplitter(branchesSplit, (dx, _dy, begin) => (prefs.branchesWidth = clamp(begin.branchesWidth + dx, 120, 600)))
dragSplitter(detailsSplit, (dx, dy, begin) => {
  if (app.classList.contains('narrow')) prefs.detailsHeight = clamp(begin.detailsHeight - dy, 80, innerHeight - 120)
  else prefs.detailsWidth = clamp(begin.detailsWidth - dx, 200, 900)
})

// ---------- Search and toggles ----------

let searchTimer: ReturnType<typeof setTimeout> | undefined
searchInput.addEventListener('input', () => {
  clearTimeout(searchTimer)
  searchTimer = setTimeout(() => applyFilter({ text: searchInput.value.trim() }), 300)
})
searchInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    clearTimeout(searchTimer)
    applyFilter({ text: searchInput.value.trim() })
  } else if (event.key === 'Escape' && searchInput.value) {
    searchInput.value = ''
    applyFilter({ text: '' })
  } else if (event.key === 'ArrowDown') {
    event.preventDefault()
    viewport.focus()
    if (!S.selected.size && S.rows.length) selectOnly(0)
  }
})
const toggleOption = (button: HTMLElement, key: 'regex' | 'matchCase') => {
  prefs[key] = !prefs[key]
  button.classList.toggle('on', prefs[key])
  savePrefs()
  applyFilter({ [key]: prefs[key] || undefined })
}
regexToggle.addEventListener('click', () => toggleOption(regexToggle, 'regex'))
caseToggle.addEventListener('click', () => toggleOption(caseToggle, 'matchCase'))
if (prefs.regex) S.filter.regex = true
if (prefs.matchCase) S.filter.matchCase = true

treeToggle.addEventListener('click', () => {
  prefs.branches = !prefs.branches
  savePrefs()
  applyLayout()
})
detailsToggle.addEventListener('click', () => {
  prefs.details = !prefs.details
  savePrefs()
  applyLayout()
  updateDetails()
})
refreshButton.addEventListener('click', () => void refreshAll())
tabButton.addEventListener('click', async () => {
  try {
    const result = await api.openTab(S.workspace?.id)
    if (!result.ok) showBanner(result.reason ?? 'Could not open the editor tab.', 'error')
  } catch (error) {
    showBanner(errorMessage(error), 'error')
  }
})

// ---------- Hooks and host events ----------

Object.assign(hooks, {
  captureScroll,
  renderRows,
  renderEmpty,
  renderTree,
  renderStatus,
  updateDetails,
  renderProblems: problems,
  updateFilterBar: () => {
    filterBar.update()
    renderHistoryChip()
  },
  reposChanged: () => {
    app.classList.toggle('multi', multi())
    filterBar.update()
    renderHistoryChip()
    renderTree()
    renderStatus()
  }
})

orca.plugin.on('repo.changed', ({ root }: { root: string }) => {
  if (repoOf(root)) scheduleRepoRefresh(root)
})

if (MODE === 'panel') {
  // The first event is the current context (already handled by start()); later ones mean focus moved.
  let lastContext: string | null = null
  orca.on('workspace.changed', ({ context }: { context: { branch: string; displayName: string } | null }) => {
    const key = context ? `${context.displayName}\n${context.branch}` : ''
    const first = lastContext === null
    if (key === lastContext) return
    lastContext = key
    if (!first) void start()
  })
}

let lastFocusRefresh = 0
addEventListener('focus', () => {
  if (Date.now() - lastFocusRefresh < 3000) return
  lastFocusRefresh = Date.now()
  if (S.workspace) scheduleRefreshAll()
})

applyLayout()
renderEmpty()
void start()
