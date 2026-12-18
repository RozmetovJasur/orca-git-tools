// The change tree: a flat list of rows drawn through a window, so 5000 files cost as little as 50.
import { h, icon } from '../dom.ts'
import { STATUS_NAMES } from '../format.ts'
import type { Row } from './tree.ts'

export const ROW_HEIGHT = 22
const INDENT = 14
const OVERSCAN = 12

export interface TreeHost {
  /** Ticks or unticks every file under `rows`. */
  check(rows: Row[], value: boolean): void
  fold(row: Row): void
  /** Enter or double click on a file. */
  open(row: Row): void
  /** Right click: `rows` is the selection the menu is about. */
  menu(x: number, y: number, rows: Row[]): void
  /** The selection or the rows changed (the toolbar may need to follow). */
  changed(): void
}

const STATUS_CLASS: Record<string, string> = { '?': 'st-new', U: 'st-U' }

function rowState(row: Row): 'all' | 'some' | 'none' {
  if (row.kind === 'file') return row.checked ? 'all' : 'none'
  return row.tri
}

export class ChangeTree {
  readonly el: HTMLElement
  rows: Row[] = []
  selected = new Set<string>()
  cursor: string | null = null
  private anchor: string | null = null
  private index = new Map<string, number>()
  private readonly sizer = h('div', { class: 'ctree-sizer' })
  private readonly win = h('div', { class: 'ctree-window' })
  private frame = 0
  private drawn = ''

  constructor(private readonly host: TreeHost) {
    this.el = h('div', { class: 'ctree', tabindex: 0, role: 'tree', 'aria-label': 'Changes' }, this.sizer, this.win)
    this.el.addEventListener('scroll', () => this.schedule())
    this.el.addEventListener('keydown', (event) => this.onKey(event))
    this.win.addEventListener('mousedown', (event) => {
      if ((event.target as HTMLElement).closest('.crow')) {
        event.preventDefault()
        this.el.focus({ preventScroll: true })
      }
    })
    this.win.addEventListener('click', (event) => this.onClick(event))
    this.win.addEventListener('dblclick', (event) => {
      const row = this.rowAt(event.target)
      if (!row || (event.target as HTMLElement).closest('input, .tw')) return
      if (row.kind === 'file') this.host.open(row)
      else this.host.fold(row)
    })
    this.win.addEventListener('contextmenu', (event) => {
      const row = this.rowAt(event.target)
      if (!row) return
      event.preventDefault()
      if (!this.selected.has(row.id)) this.select(row.id, false, false)
      this.host.menu(event.clientX, event.clientY, this.selectedRows())
    })
    new ResizeObserver(() => this.schedule()).observe(this.el)
  }

  selectedRows(): Row[] {
    const rows = this.rows.filter((r) => this.selected.has(r.id))
    if (!rows.length) {
      const cur = this.cursorRow()
      return cur ? [cur] : []
    }
    return rows
  }

  cursorRow(): Row | undefined {
    return this.cursor === null ? undefined : this.rows[this.index.get(this.cursor) ?? -1]
  }

  /** Replaces the rows; the scroll position, cursor and selection stay where they are. */
  setRows(rows: Row[]): void {
    this.rows = rows
    this.index = new Map(rows.map((r, i) => [r.id, i]))
    for (const id of [...this.selected]) if (!this.index.has(id)) this.selected.delete(id)
    if (this.cursor !== null && !this.index.has(this.cursor)) {
      this.cursor = this.selected.values().next().value ?? null
    }
    this.sizer.style.height = `${rows.length * ROW_HEIGHT}px`
    this.drawn = ''
    this.draw()
  }

  /** Marks the selected and current rows in place: the elements stay, so a double click still lands on one. */
  redraw(): void {
    for (const el of this.win.children) {
      const row = this.rows[Number((el as HTMLElement).dataset.i)]
      if (!row) continue
      const selected = this.selected.has(row.id)
      el.classList.toggle('sel', selected)
      el.classList.toggle('cur', this.cursor === row.id)
      el.setAttribute('aria-selected', String(selected))
    }
    if (this.cursor !== null) this.el.setAttribute('aria-activedescendant', `crow-${this.index.get(this.cursor) ?? ''}`)
  }

  private schedule(): void {
    if (this.frame) return
    this.frame = requestAnimationFrame(() => {
      this.frame = 0
      this.draw()
    })
  }

  private draw(): void {
    const height = this.el.clientHeight || 400
    const first = Math.max(0, Math.floor(this.el.scrollTop / ROW_HEIGHT) - OVERSCAN)
    const last = Math.min(this.rows.length, Math.ceil((this.el.scrollTop + height) / ROW_HEIGHT) + OVERSCAN)
    const key = `${first}:${last}`
    if (key === this.drawn) return
    this.drawn = key
    this.win.style.transform = `translateY(${first * ROW_HEIGHT}px)`
    const out: HTMLElement[] = []
    for (let i = first; i < last; i++) out.push(this.renderRow(this.rows[i], i))
    this.win.replaceChildren(...out)
    if (this.cursor !== null) this.el.setAttribute('aria-activedescendant', `crow-${this.index.get(this.cursor) ?? ''}`)
  }

  private renderRow(row: Row, i: number): HTMLElement {
    const cls = ['crow', row.kind, this.selected.has(row.id) ? 'sel' : '', this.cursor === row.id ? 'cur' : ''].filter(Boolean)
    const pad = `padding-left:${4 + row.depth * INDENT}px`
    const children: (Node | string | null)[] = []
    const foldable = row.kind !== 'file'
    children.push(
      foldable
        ? h('span', { class: `tw${row.expanded ? '' : ' folded'}`, title: row.expanded ? 'Collapse' : 'Expand' }, icon('chevronDown'))
        : h('span', { class: 'tw none' })
    )
    const state = rowState(row)
    const checkable = row.kind === 'repo' || row.checkable
    if (checkable) {
      children.push(h('input', { type: 'checkbox', class: 'cbox', tabindex: -1, checked: state === 'all', indeterminate: state === 'some', 'aria-label': 'Include in commit' }))
    } else children.push(h('span', { class: 'cbox none' }))
    let title = ''
    if (row.kind === 'repo') {
      children.push(icon('branch', 'kind'), h('span', { class: 'name strong' }, row.name), row.branch ? h('span', { class: 'meta branch' }, row.branch) : null, h('span', { class: 'count' }, String(row.count)))
      title = `${row.name}${row.branch ? ` on ${row.branch}` : ''}: ${row.count} change${row.count === 1 ? '' : 's'}${row.operation ? ` (${row.operation} in progress)` : ''}`
    } else if (row.kind === 'group') {
      children.push(h('span', { class: `name strong g-${row.group}` }, row.label), h('span', { class: 'count' }, String(row.count)))
      title = `${row.label}: ${row.count} file${row.count === 1 ? '' : 's'}`
    } else if (row.kind === 'dir') {
      children.push(icon('folder', 'kind'), h('span', { class: 'name dirname' }, row.name), h('span', { class: 'count' }, `${row.count} file${row.count === 1 ? '' : 's'}`))
      title = row.path
    } else {
      const f = row.file
      const base = f.path.slice(f.path.lastIndexOf('/') + 1)
      children.push(
        icon('file', 'kind'),
        h('span', { class: 'name' }, base),
        f.oldPath ? h('span', { class: 'dir', title: f.oldPath }, `← ${f.oldPath.slice(f.oldPath.lastIndexOf('/') + 1)}`) : null,
        f.keptOnDisk ? h('span', { class: 'dir' }, 'kept on disk') : null
      )
      const names: Record<string, string> = { ...STATUS_NAMES, '?': 'Unversioned', U: 'Conflict' }
      title = `${names[f.status] ?? f.status}: ${f.oldPath ? `${f.oldPath} → ` : ''}${f.path}`
      cls.push(STATUS_CLASS[f.status] ?? `st-${f.status}`)
    }
    return h('div', { class: cls.join(' '), id: `crow-${i}`, role: 'treeitem', 'aria-selected': String(this.selected.has(row.id)), 'aria-level': String(row.depth + 1), 'aria-expanded': foldable ? String(row.expanded) : undefined, title, style: pad, dataset: { i: String(i) } }, ...children)
  }

  private rowAt(target: EventTarget | null): Row | undefined {
    const el = (target as HTMLElement | null)?.closest<HTMLElement>('.crow')
    return el ? this.rows[Number(el.dataset.i)] : undefined
  }

  private onClick(event: MouseEvent): void {
    const target = event.target as HTMLElement
    const row = this.rowAt(target)
    if (!row) return
    if (target.closest('.tw') && row.kind !== 'file') return this.host.fold(row)
    if (target.closest('input.cbox')) {
      const group = this.selected.has(row.id) && this.selected.size > 1 ? this.selectedRows() : [row]
      this.host.check(group, rowState(row) !== 'all')
      return
    }
    this.select(row.id, event.shiftKey, event.ctrlKey || event.metaKey)
  }

  select(id: string, range: boolean, toggle: boolean): void {
    const i = this.index.get(id)
    if (i === undefined) return
    if (range && this.anchor !== null && this.index.has(this.anchor)) {
      const a = this.index.get(this.anchor)!
      if (!toggle) this.selected.clear()
      for (let k = Math.min(a, i); k <= Math.max(a, i); k++) this.selected.add(this.rows[k].id)
    } else if (toggle) {
      if (this.selected.has(id)) this.selected.delete(id)
      else this.selected.add(id)
      this.anchor = id
    } else {
      this.selected = new Set([id])
      this.anchor = id
    }
    this.cursor = id
    this.ensureVisible(i)
    this.redraw()
    this.host.changed()
  }

  private ensureVisible(i: number): void {
    const top = i * ROW_HEIGHT
    const height = this.el.clientHeight
    if (top < this.el.scrollTop) this.el.scrollTop = top
    else if (top + ROW_HEIGHT > this.el.scrollTop + height) this.el.scrollTop = top + ROW_HEIGHT - height
  }

  private onKey(event: KeyboardEvent): void {
    if (!this.rows.length) return
    const at = this.cursor === null ? -1 : (this.index.get(this.cursor) ?? -1)
    const go = (to: number) => {
      const k = Math.max(0, Math.min(this.rows.length - 1, to))
      this.select(this.rows[k].id, event.shiftKey, false)
    }
    const row = this.rows[at]
    switch (event.key) {
      case 'ArrowDown':
        go(at + 1)
        break
      case 'ArrowUp':
        go(at < 0 ? 0 : at - 1)
        break
      case 'Home':
        go(0)
        break
      case 'End':
        go(this.rows.length - 1)
        break
      case 'PageDown':
        go(at + Math.max(1, Math.floor(this.el.clientHeight / ROW_HEIGHT) - 1))
        break
      case 'PageUp':
        go(at - Math.max(1, Math.floor(this.el.clientHeight / ROW_HEIGHT) - 1))
        break
      case 'ArrowRight':
        if (row && row.kind !== 'file') {
          if (!row.expanded) this.host.fold(row)
          else go(at + 1)
        }
        break
      case 'ArrowLeft':
        if (row && row.kind !== 'file' && row.expanded) this.host.fold(row)
        else if (row) {
          for (let k = at - 1; k >= 0; k--) {
            if (this.rows[k].depth < row.depth) {
              go(k)
              break
            }
          }
        }
        break
      case ' ':
        if (row && (row.kind === 'repo' || row.checkable)) {
          const targets = this.selected.has(row.id) && this.selected.size > 1 ? this.selectedRows() : [row]
          this.host.check(targets, rowState(row) !== 'all')
        }
        break
      case 'Enter':
        if (row) {
          if (row.kind === 'file') this.host.open(row)
          else this.host.fold(row)
        }
        break
      case 'a':
        if (!(event.ctrlKey || event.metaKey)) return
        this.selected = new Set(this.rows.map((r) => r.id))
        this.redraw()
        this.host.changed()
        break
      case 'ContextMenu': {
        if (!row) return
        const box = (this.el.querySelector('.crow.cur') ?? this.el).getBoundingClientRect()
        this.host.menu(box.left + 24, box.bottom, this.selectedRows())
        break
      }
      default:
        return
    }
    event.preventDefault()
  }
}
