import type { DiffHunk, DiffLine, FileChange, FileDiff } from '../shared/protocol.ts'
import { api, errorMessage, orca } from './api.ts'
import { h, icon } from './dom.ts'
import { changedRange, changeStarts, splitRows } from './diffmodel.ts'
import { shortHash, STATUS_NAMES } from './format.ts'
import { closePopups } from './menu.ts'
import { ensureDiffStyles } from './diffstyle.ts'

export type DiffMode = 'split' | 'unified'

export interface DiffOptions {
  root: string
  hash: string
  files: FileChange[]
  index: number
  mode?: DiffMode
  wholeFile?: boolean
  /** The uncommitted changes of the files (HEAD against the disk); `hash` is HEAD, or 40 zeros without commits. */
  working?: boolean
  /** Called when the user switches layout or context, to remember it. */
  onPrefs?(mode: DiffMode, wholeFile: boolean): void
  /** Fills the page of its own editor tab: no close button, Escape does nothing. */
  embedded?: boolean
}

let closeOpen: (() => void) | null = null

/** Highlight ranges for lines paired with a counterpart: only the changed middle is emphasised. */
function wordRanges(hunks: DiffHunk[]): Map<DiffLine, [number, number]> {
  const ranges = new Map<DiffLine, [number, number]>()
  for (const hunk of hunks) {
    for (const { left, right } of splitRows(hunk)) {
      if (left?.kind !== '-' || right?.kind !== '+' || left.text.length > 2000 || right.text.length > 2000) continue
      const range = changedRange(left.text, right.text)
      if (!range) continue
      ranges.set(left, [range[0], range[1]])
      ranges.set(right, [range[0], range[2]])
    }
  }
  return ranges
}

function code(line: DiffLine | undefined, ranges: Map<DiffLine, [number, number]>): HTMLElement {
  if (!line) return h('div', { class: 'd-code d-empty' })
  const range = ranges.get(line)
  const cls = `d-code ${line.kind === '+' ? 'add' : line.kind === '-' ? 'del' : ''}`
  if (!range || range[0] === range[1]) return h('div', { class: cls }, line.text || '\u200b')
  return h(
    'div',
    { class: cls },
    line.text.slice(0, range[0]),
    h('span', { class: 'word' }, line.text.slice(range[0], range[1])),
    line.text.slice(range[1])
  )
}

const num = (value: number | undefined, kind?: string) =>
  h('div', { class: `d-num ${kind === '+' ? 'add' : kind === '-' ? 'del' : ''}` }, value === undefined ? '' : String(value))

const hunkRow = (hunk: DiffHunk) =>
  h('div', { class: 'd-hunk' }, `@@ -${hunk.oldStart} +${hunk.newStart} @@`, hunk.section ? h('span', { class: 'section' }, hunk.section) : null)

function renderLines(diff: FileDiff, mode: DiffMode): { rows: HTMLElement[]; changes: HTMLElement[] } {
  const ranges = wordRanges(diff.hunks)
  const rows: HTMLElement[] = []
  const changed: boolean[] = []
  for (const hunk of diff.hunks) {
    if (diff.hunks.length > 1 || hunk.oldStart > 1 || hunk.newStart > 1) {
      rows.push(hunkRow(hunk))
      changed.push(false)
    }
    if (mode === 'split') {
      for (const { left, right } of splitRows(hunk)) {
        const isChange = left?.kind !== ' ' || right?.kind !== ' '
        rows.push(
          h('div', { class: `d-row${isChange ? ' change' : ''}` }, num(left?.old, left?.kind), code(left, ranges), num(right?.new, right?.kind), code(right, ranges))
        )
        changed.push(isChange)
      }
    } else {
      for (const line of hunk.lines) {
        rows.push(h('div', { class: `d-row${line.kind === ' ' ? '' : ' change'}` }, num(line.old, line.kind), num(line.new, line.kind), code(line, ranges)))
        changed.push(line.kind !== ' ')
      }
    }
  }
  return { rows, changes: changeStarts(changed, Boolean).map((i) => rows[i]) }
}

const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'
const isZero = (hash: string) => /^0+$/.test(hash)
const revisionLabel = (hash: string) => (hash === EMPTY_TREE ? 'Empty' : shortHash(hash))

/** Opens the full-window viewer on `files[index]`; Escape closes it, Alt+↑/↓ moves between files. */
export function openDiff(options: DiffOptions): void {
  closeOpen?.()
  closePopups()
  ensureDiffStyles()
  const { root, hash, files } = options
  const working = Boolean(options.working)
  let index = Math.max(0, Math.min(options.index, files.length - 1))
  let mode: DiffMode = options.mode ?? (innerWidth < 700 ? 'unified' : 'split')
  let wholeFile = Boolean(options.wholeFile)
  let diff: FileDiff | null = null
  let shown = ''
  let changes: HTMLElement[] = []
  let token = 0

  const title = h('div', { class: 'diff-title' })
  const counter = h('span', { class: 'muted diff-counter' })
  const differences = h('span', { class: 'muted diff-differences' })
  const body = h('div', { class: 'diff-body', tabindex: '-1' })
  const button = (iconName: Parameters<typeof icon>[0], tip: string, run: () => void) =>
    h('button', { class: 'tool', title: tip, 'aria-label': tip, onclick: run }, icon(iconName))
  const prevFile = h('button', { class: 'tool', title: 'Previous file (Alt+↑)', 'aria-label': 'Previous file', onclick: () => go(index - 1) }, '‹ File')
  const nextFile = h('button', { class: 'tool', title: 'Next file (Alt+↓)', 'aria-label': 'Next file', onclick: () => go(index + 1) }, 'File ›')
  const modeButton = h('button', { class: 'tool', onclick: () => setMode(mode === 'split' ? 'unified' : 'split') })
  const wholeButton = h('button', { class: 'tool', title: 'Show the whole file instead of the changed regions', onclick: () => setWhole(!wholeFile) }, 'Whole file')
  const view = h(
    'div',
    { class: 'diff-view', role: 'dialog', 'aria-modal': 'true' },
    h(
      'div',
      { class: 'diff-header' },
      title,
      h('div', { class: 'spacer' }),
      differences,
      h('button', { class: 'tool', title: 'Previous change (Shift+F7)', 'aria-label': 'Previous change', onclick: () => jump(-1) }, '↑ Change'),
      h('button', { class: 'tool', title: 'Next change (F7)', 'aria-label': 'Next change', onclick: () => jump(1) }, '↓ Change'),
      h('span', { class: 'sep' }),
      prevFile,
      counter,
      nextFile,
      h('span', { class: 'sep' }),
      modeButton,
      wholeButton,
      options.embedded ? null : button('close', 'Close (Esc)', () => close())
    ),
    body
  )

  /** The two revisions being compared: [left, right]. */
  function sides(): [string, string] {
    const file = files[index]
    if (working) return [isZero(hash) ? 'HEAD (no commits)' : `HEAD ${shortHash(hash)}`, 'On disk']
    if (file.base) return [revisionLabel(file.base), file.tip ? revisionLabel(file.tip) : shortHash(hash)]
    return [`${shortHash(hash)}^`, shortHash(hash)]
  }

  function syncHeader(): void {
    const file = files[index]
    const letter = file.status[0] ?? 'M'
    title.replaceChildren(
      h('span', { class: `status-letter st-${letter}`, title: STATUS_NAMES[letter] ?? file.status }, letter),
      h('span', { class: 'path', title: file.path }, file.oldPath && file.oldPath !== file.path ? `${file.oldPath} → ${file.path}` : file.path),
      h('span', { class: 'mono muted' }, working ? 'Uncommitted changes' : shortHash(hash))
    )
    counter.textContent = `${index + 1}/${files.length} files`
    if (options.embedded) document.title = `${file.path.slice(file.path.lastIndexOf('/') + 1)} ${working ? '(uncommitted)' : `@${shortHash(hash)}`}`
    prevFile.disabled = index === 0
    nextFile.disabled = index === files.length - 1
    modeButton.textContent = mode === 'split' ? 'Side-by-side' : 'Unified'
    modeButton.title = mode === 'split' ? 'Switch to a unified view' : 'Switch to a side-by-side view'
    modeButton.classList.toggle('on', mode === 'split')
    wholeButton.classList.toggle('on', wholeFile)
  }

  function render(): void {
    if (!diff) return
    const note = (text: string) => h('div', { class: 'diff-note muted' }, text)
    differences.textContent = ''
    if (diff.binary) {
      body.replaceChildren(note('Binary file: no text changes to show.'))
      changes = []
      return
    }
    if (!diff.hunks.length) {
      body.replaceChildren(note(files[index].oldPath ? 'File renamed without content changes.' : 'No content changes.'))
      changes = []
      return
    }
    const digits = String(Math.max(...diff.hunks.map((x) => Math.max(x.oldStart, x.newStart) + x.lines.length))).length
    const rendered = renderLines(diff, mode)
    changes = rendered.changes
    differences.textContent = `${changes.length} difference${changes.length === 1 ? '' : 's'}`
    const [left, right] = sides()
    const heads =
      mode === 'split'
        ? h('div', { class: 'd-row d-sides' }, h('div', { class: 'd-num' }), h('div', { class: 'd-side', title: left }, left), h('div', { class: 'd-num' }), h('div', { class: 'd-side', title: right }, right))
        : h('div', { class: 'd-row d-sides unified-sides' }, h('div', { class: 'd-side', title: `${left} → ${right}` }, `${left} → ${right}`))
    const lines = h('div', { class: `diff-lines ${mode}`, style: `--num-w: ${digits + 2}ch` }, heads, ...rendered.rows)
    body.replaceChildren(...(diff.truncated ? [note('This diff is too large: only the beginning is shown.')] : []), lines)
  }

  async function load(): Promise<void> {
    const mine = ++token
    syncHeader()
    diff = null
    shown = ''
    body.replaceChildren(h('div', { class: 'diff-note muted' }, 'Loading…'))
    try {
      const result = await api.diff(root, hash, files[index], wholeFile, working)
      if (mine !== token) return
      diff = result
      shown = JSON.stringify(result)
      render()
      body.scrollTop = 0
      if (wholeFile && changes.length) jump(1, -Infinity)
    } catch (error) {
      if (mine === token) body.replaceChildren(h('div', { class: 'diff-note error' }, errorMessage(error)))
    }
  }

  /** Reads the file again without a loading state; draws only when the content changed, keeping the scroll position. */
  async function reload(): Promise<void> {
    if (!working || !diff) return
    const mine = ++token
    try {
      const result = await api.diff(root, hash, files[index], wholeFile, working)
      if (mine !== token) return
      const text = JSON.stringify(result)
      if (text === shown) return
      shown = text
      diff = result
      const top = body.scrollTop
      const left = body.scrollLeft
      render()
      body.scrollTop = top
      body.scrollLeft = left
    } catch {
      // Keep what is shown; the next focus or change tries again.
    }
  }

  function go(next: number): void {
    if (next < 0 || next >= files.length || next === index) return
    index = next
    void load()
  }

  function setMode(next: DiffMode): void {
    mode = next
    options.onPrefs?.(mode, wholeFile)
    syncHeader()
    const top = body.scrollTop
    render()
    body.scrollTop = top
  }

  function setWhole(next: boolean): void {
    wholeFile = next
    options.onPrefs?.(mode, wholeFile)
    void load()
  }

  /** Scrolls the next or previous block of changes to just below the top of the view. */
  function jump(direction: 1 | -1, from = body.getBoundingClientRect().top + 40): void {
    if (!changes.length) return
    const top = body.getBoundingClientRect().top + 40
    const offsets = changes.map((el) => el.getBoundingClientRect().top - from)
    let i = direction > 0 ? offsets.findIndex((y) => y > 2) : offsets.findLastIndex((y) => y < -2)
    if (i < 0) i = direction > 0 ? 0 : changes.length - 1
    body.scrollTop += changes[i].getBoundingClientRect().top - top
  }

  function onKey(event: KeyboardEvent): void {
    if (event.key === 'Escape' && !options.embedded) close()
    else if (event.altKey && event.key === 'ArrowUp') go(index - 1)
    else if (event.altKey && event.key === 'ArrowDown') go(index + 1)
    else if (event.key === 'F7') jump(event.shiftKey ? -1 : 1)
    else return
    event.preventDefault()
    event.stopPropagation()
  }

  let changeTimer: ReturnType<typeof setTimeout> | undefined
  const onFocus = () => void reload()
  const subscription = working
    ? orca.plugin.on('repo.changed', ({ root: changed }: { root: string }) => {
        if (changed !== root) return
        clearTimeout(changeTimer)
        changeTimer = setTimeout(() => void reload(), 200)
      })
    : null
  if (working) addEventListener('focus', onFocus)

  const previousFocus = document.activeElement as HTMLElement | null
  function close(): void {
    token++
    clearTimeout(changeTimer)
    subscription?.dispose()
    removeEventListener('focus', onFocus)
    document.removeEventListener('keydown', onKey, true)
    view.remove()
    closeOpen = null
    previousFocus?.focus({ preventScroll: true })
  }

  closeOpen = close
  document.addEventListener('keydown', onKey, true)
  document.body.append(view)
  body.focus({ preventScroll: true })
  void load()
}
