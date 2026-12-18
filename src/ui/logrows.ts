// The commit table: virtual rows, the repository stripe, selection and keyboard navigation.
import { copyText } from './api.ts'
import { showBanner } from './banner.ts'
import { h, icon } from './dom.ts'
import { fullDate, refLabels, relativeDate, shortHash } from './format.ts'
import { graphSvg, ROW_HEIGHT } from './graph.ts'
import { loadMore, pickWorkspace, refreshAll } from './logload.ts'
import { commitMenu } from './logmenu.ts'
import { S, anyLoading, hooks, isFiltered, multi, repoOf } from './logstate.ts'
import { headOf, repoColorVar, rowKey, type LogRow } from './repos.ts'

export const header = h(
  'div',
  { class: 'header columns' },
  h('div', { class: 'subject' }, 'Subject'),
  h('div', { class: 'author' }, 'Author'),
  h('div', { class: 'date' }, 'Date'),
  h('div', { class: 'hash' }, 'Hash')
)
const sizer = h('div', { class: 'sizer' })
export const viewport = h('div', { class: 'viewport', tabindex: 0, role: 'grid', 'aria-multiselectable': 'true' }, sizer)
const empty = h('div', { class: 'empty' })
export const logPane = h('section', { class: 'pane log' }, header, viewport, empty)

const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v))

// ---------- Rendering ----------

export function renderEmpty(): void {
  let text = ''
  if (!S.workspace) text = S.loadError ?? 'Loading…'
  else if (S.loadError) text = S.loadError
  else if (!S.rows.length) {
    text = anyLoading() ? 'Loading…' : isFiltered() || S.filter.branches?.length || S.filter.repos?.length ? 'No commits match the filters.' : 'No commits yet.'
  }
  empty.style.display = text ? '' : 'none'
  if (!S.workspace && S.choices.length) {
    empty.replaceChildren(
      h('div', {}, text),
      h(
        'div',
        { class: 'choices' },
        ...S.choices.map((choice) =>
          h(
            'button',
            { class: 'choice', title: choice.path, onclick: () => pickWorkspace(choice.id) },
            h('span', { class: 'choice-path' }, choice.path),
            choice.branch ? h('span', { class: 'choice-branch' }, choice.branch) : ''
          )
        )
      )
    )
    return
  }
  empty.replaceChildren(text, S.loadError && S.workspace ? h('button', { class: 'btn', onclick: () => void refreshAll() }, 'Retry') : '')
}

function rowElement(index: number): HTMLElement {
  const commit = S.rows[index]
  const repo = repoOf(commit.root)!
  const head = headOf(repo)
  const per = S.perRepo.get(commit.root)
  const isHead = commit.hash === head.hash
  const dim = !isFiltered() && Boolean(per && per.reachable.size > 0 && !per.reachable.has(commit.hash))
  const labels = refLabels(commit.refs, head.branch)
  const subject = h('div', { class: 'cell subject' })
  subject.innerHTML = graphSvg(S.graph[index], { head: isHead, dim, merge: commit.parents.length > 1 })
  subject.append(h('span', { class: 'text' }, commit.subject))
  if (labels.length) {
    subject.append(
      h(
        'span',
        { class: 'refs' },
        ...labels.map((label) =>
          h(
            'span',
            { class: `ref ${label.kind}${label.current ? ' current' : ''}`, title: label.refs.join(', ') },
            icon(label.kind === 'tag' ? 'tag' : label.current ? 'star' : 'branch'),
            h('span', null, label.text)
          )
        )
      )
    )
  }
  const committerDiffers = commit.committer !== commit.author
  const selected = S.selected.has(commit.key)
  return h(
    'div',
    {
      class: `row columns${selected ? ' selected' : ''}${dim ? ' dim' : ''}${isHead ? ' head' : ''}`,
      style: `top:${index * ROW_HEIGHT}px`,
      dataset: { index: String(index), root: commit.root },
      role: 'row',
      'aria-selected': String(selected)
    },
    subject,
    h(
      'div',
      {
        class: `cell author${repo.refs?.me && commit.author === repo.refs.me ? ' me' : ''}`,
        title: `${commit.author} <${commit.email}>${committerDiffers ? `\nCommitted by ${commit.committer}` : ''}`
      },
      commit.author + (committerDiffers ? '*' : '')
    ),
    h('div', { class: 'cell date', title: fullDate(commit.authorTime) }, relativeDate(commit.authorTime)),
    h('div', { class: 'cell hash mono', title: commit.hash }, shortHash(commit.hash)),
    multi() ? h('span', { class: 'stripe', style: `background:${repoColorVar(repo.color)}`, title: repo.label }) : null
  )
}

/** Remembers the row at the top of the view; the returned function keeps it there after the rows changed. */
export function captureScroll(): () => void {
  const top = viewport.scrollTop
  const index = Math.floor(top / ROW_HEIGHT)
  const row = S.rows[index]
  if (!row || top < ROW_HEIGHT) return () => {}
  const offset = top - index * ROW_HEIGHT
  return () => {
    const next = S.indexByKey.get(row.key)
    if (next === undefined || next === index) return
    sizer.style.height = `${(S.rows.length + (S.hasMore ? 1 : 0)) * ROW_HEIGHT}px`
    viewport.scrollTop = next * ROW_HEIGHT + offset
  }
}

let renderQueued = false
export function renderRows(): void {
  if (renderQueued) return
  renderQueued = true
  requestAnimationFrame(() => {
    renderQueued = false
    const top = viewport.scrollTop
    const height = viewport.clientHeight || 600
    const first = Math.max(0, Math.floor(top / ROW_HEIGHT) - 10)
    const last = Math.min(S.rows.length, Math.ceil((top + height) / ROW_HEIGHT) + 10)
    sizer.style.height = `${(S.rows.length + (S.hasMore ? 1 : 0)) * ROW_HEIGHT}px`
    const children: HTMLElement[] = []
    for (let i = first; i < last; i++) children.push(rowElement(i))
    if (S.hasMore && last >= S.rows.length) {
      children.push(h('div', { class: 'loading-more', style: `top:${S.rows.length * ROW_HEIGHT}px` }, h('div', { class: 'spin' })))
    }
    sizer.replaceChildren(...children)
    renderEmpty()
    if (S.hasMore && last >= S.rows.length - 40) void loadMore()
  })
}

viewport.addEventListener('scroll', renderRows, { passive: true })

// ---------- Selection ----------

export const selectedKeys = (): string[] => [...S.selected].filter((k) => S.indexByKey.has(k)).sort((a, b) => S.indexByKey.get(a)! - S.indexByKey.get(b)!)
export const selectedRows = (): LogRow[] => selectedKeys().map((k) => S.rows[S.indexByKey.get(k)!])

/** The selected commits grouped by repository, in row order. */
export function selectionByRoot(): Map<string, LogRow[]> {
  const groups = new Map<string, LogRow[]>()
  for (const row of selectedRows()) groups.set(row.root, [...(groups.get(row.root) ?? []), row])
  return groups
}

function ensureVisible(index: number): void {
  const top = index * ROW_HEIGHT
  if (top < viewport.scrollTop) viewport.scrollTop = top
  else if (top + ROW_HEIGHT > viewport.scrollTop + viewport.clientHeight) viewport.scrollTop = top + ROW_HEIGHT - viewport.clientHeight
}

function selectionChanged(): void {
  renderRows()
  hooks.updateDetails()
}

export function selectOnly(index: number): void {
  if (index < 0 || index >= S.rows.length) return
  S.selected.clear()
  S.selected.add(S.rows[index].key)
  S.anchor = S.cursor = index
  ensureVisible(index)
  selectionChanged()
}

function selectRange(to: number, additive: boolean): void {
  if (to < 0 || to >= S.rows.length) return
  if (S.anchor < 0) S.anchor = to
  if (!additive) S.selected.clear()
  for (let i = Math.min(S.anchor, to); i <= Math.max(S.anchor, to); i++) S.selected.add(S.rows[i].key)
  S.cursor = to
  ensureVisible(to)
  selectionChanged()
}

/** Selects a commit and scrolls to it, loading more of the log when it is further down. */
export async function jumpTo(root: string, hash: string): Promise<void> {
  const key = rowKey(root, hash)
  const generation = S.generation
  let index = S.indexByKey.get(key)
  while (index === undefined && S.hasMore && S.rows.length < 10_000) {
    // A load already in flight makes loadMore() return at once: wait for it instead of spinning.
    if (anyLoading()) await new Promise((resolve) => setTimeout(resolve, 50))
    else if (!(await loadMore())) break
    // The log was reloaded (a filter, a refresh, a double-click on a branch): this jump is stale.
    if (generation !== S.generation) return
    index = S.indexByKey.get(key)
  }
  if (index === undefined) {
    showBanner(isFiltered() || S.filter.branches?.length || S.filter.repos?.length ? 'That commit is hidden by the current filters.' : 'That commit is not in the log.', 'info')
    return
  }
  selectOnly(index)
  viewport.scrollTop = Math.max(0, index * ROW_HEIGHT - viewport.clientHeight / 3)
  viewport.focus({ preventScroll: true })
}

export function copyHashes(): void {
  const hashes = selectedRows().map((r) => r.hash)
  if (copyText(hashes.join(' '))) showBanner(`Copied ${hashes.length === 1 ? shortHash(hashes[0]) : `${hashes.length} hashes`}.`, 'success')
}

viewport.addEventListener('mousedown', (event) => {
  const row = (event.target as HTMLElement).closest<HTMLElement>('.row')
  if (!row) return
  const index = Number(row.dataset.index)
  const key = S.rows[index]?.key
  if (!key) return
  viewport.focus({ preventScroll: true })
  if (event.button === 2) {
    if (!S.selected.has(key)) selectOnly(index)
    return
  }
  if (event.button !== 0) return
  if (event.shiftKey) selectRange(index, event.ctrlKey || event.metaKey)
  else if (event.ctrlKey || event.metaKey) {
    if (S.selected.has(key)) S.selected.delete(key)
    else S.selected.add(key)
    S.anchor = S.cursor = index
    selectionChanged()
  } else selectOnly(index)
})

viewport.addEventListener('contextmenu', (event) => {
  event.preventDefault()
  if ((event.target as HTMLElement).closest('.row') && S.selected.size) commitMenu(event.clientX, event.clientY, viewport)
})

viewport.addEventListener('keydown', (event) => {
  const mod = event.ctrlKey || event.metaKey
  const page = Math.max(1, Math.floor(viewport.clientHeight / ROW_HEIGHT) - 1)
  const move = (to: number) => {
    to = clamp(to, 0, S.rows.length - 1)
    if (event.shiftKey) selectRange(to, mod)
    else selectOnly(to)
  }
  switch (event.key) {
    case 'ArrowDown':
      move(S.cursor + 1)
      break
    case 'ArrowUp':
      move(S.cursor < 0 ? 0 : S.cursor - 1)
      break
    case 'PageDown':
      move(S.cursor + page)
      break
    case 'PageUp':
      move(S.cursor - page)
      break
    case 'Home':
      move(0)
      break
    case 'End':
      move(S.rows.length - 1)
      break
    case 'a':
    case 'A':
      if (!mod) return
      S.rows.forEach((r) => S.selected.add(r.key))
      S.anchor = 0
      S.cursor = S.rows.length - 1
      selectionChanged()
      break
    case 'c':
    case 'C':
      if (!mod || !S.selected.size) return
      copyHashes()
      break
    case 'F10':
      if (!event.shiftKey) return
    // falls through
    case 'ContextMenu': {
      if (!S.selected.size) return
      const rect = viewport.getBoundingClientRect()
      commitMenu(rect.left + 40, rect.top + Math.max(0, (S.cursor + 1) * ROW_HEIGHT - viewport.scrollTop), viewport)
      break
    }
    case 'Escape':
      if (!S.selected.size) return
      S.selected.clear()
      selectionChanged()
      break
    default:
      return
  }
  event.preventDefault()
})
