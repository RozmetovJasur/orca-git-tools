// The Stash tab: stashes of every repository, their files, and Apply / Pop / Drop.
import type { FileChange, RepoInfo, StashEntry } from '../../shared/protocol.ts'
import { api, errorMessage } from '../api.ts'
import { confirm } from '../dialogs.ts'
import { h, icon } from '../dom.ts'
import { relativeDate, STATUS_NAMES } from '../format.ts'

export interface StashHost {
  repos(): RepoInfo[]
  banner(text: string, kind: 'success' | 'error' | 'info'): void
  /** After apply, pop or drop: the changes list must be read again. */
  changed(): void
  showDiff(root: string, hash: string, files: FileChange[], index: number): void
}

interface Item {
  root: string
  repo: string
  stash: StashEntry
}

export const parseStashMessage = (message: string): { branch: string; text: string } => {
  const m = /^(?:WIP on|On) ([^:]+): ([\s\S]*)$/.exec(message)
  return m ? { branch: m[1], text: m[2] } : { branch: '', text: message }
}

export function createStashTab(host: StashHost): { el: HTMLElement; refresh(): Promise<void>; reset(): void } {
  let items: Item[] = []
  let selected: Item | null = null
  let files: FileChange[] | string | null = null
  let note: string | null = null
  let listToken = 0
  let filesToken = 0
  let loadedOnce = false
  const list = h('div', { class: 'stash-list', tabindex: 0, role: 'listbox', 'aria-label': 'Stashes' })
  const filesBox = h('div', { class: 'stash-files' })
  const button = (label: string, tip: string, run: () => void) => h('button', { class: 'btn small', title: tip, onclick: run }, label)
  const apply = button('Apply', 'Apply the stash and keep it', () => void act(false))
  const pop = button('Pop', 'Apply the stash and remove it', () => void act(true))
  const drop = button('Drop', 'Delete the stash', () => void remove())
  const el = h(
    'div',
    { class: 'stash-tab' },
    h('div', { class: 'stash-tools' }, apply, pop, drop),
    h('div', { class: 'stash-split' }, list, filesBox)
  )

  const same = (a: Item | null, b: Item) => a?.root === b.root && a.stash.hash === b.stash.hash
  const sync = () => {
    for (const b of [apply, pop, drop]) (b as HTMLButtonElement).disabled = !selected
  }

  function render(): void {
    sync()
    if (!items.length) {
      list.replaceChildren(h('div', { class: 'empty-note muted' }, note ?? (loadedOnce ? 'No stashes. Use Stash… on the Commit tab to put changes aside.' : 'Loading…')))
      filesBox.replaceChildren()
      return
    }
    const several = new Set(items.map((i) => i.root)).size > 1
    const rows: HTMLElement[] = []
    let last = ''
    for (const item of items) {
      if (several && item.root !== last) {
        last = item.root
        rows.push(h('div', { class: 'stash-repo' }, item.repo))
      }
      const { branch, text } = parseStashMessage(item.stash.message)
      rows.push(
        h(
          'div',
          { class: `stash-row${same(selected, item) ? ' sel' : ''}`, role: 'option', 'aria-selected': String(same(selected, item)), title: item.stash.message, onclick: () => select(item) },
          icon('stash', 'kind'),
          h('div', { class: 'stash-text' }, h('div', { class: 'name' }, text || '(no message)'), h('div', { class: 'muted small-line' }, `${branch ? `${branch} · ` : ''}${relativeDate(item.stash.time)}`))
        )
      )
    }
    list.replaceChildren(...rows)
    renderFiles()
  }

  function renderFiles(): void {
    if (!selected) return filesBox.replaceChildren(h('div', { class: 'muted empty-note' }, 'Select a stash to see its files.'))
    if (files === null) return filesBox.replaceChildren(h('div', { class: 'muted empty-note' }, 'Loading…'))
    if (typeof files === 'string') return filesBox.replaceChildren(h('div', { class: 'error-text empty-note' }, files))
    const shown = files
    filesBox.replaceChildren(
      h('div', { class: 'files-title' }, `${shown.length} file${shown.length === 1 ? '' : 's'}`),
      ...shown.map((f, i) => {
        const letter = f.status[0] ?? 'M'
        const slash = f.path.lastIndexOf('/')
        return h(
          'div',
          { class: `srow st-${letter}`, tabindex: 0, title: `${STATUS_NAMES[letter] ?? f.status}: ${f.path}\nDouble-click to show the changes`, ondblclick: () => host.showDiff(selected!.root, selected!.stash.hash, shown, i), onkeydown: (e: KeyboardEvent) => e.key === 'Enter' && host.showDiff(selected!.root, selected!.stash.hash, shown, i) },
          icon('file', 'kind'),
          h('span', { class: 'name' }, f.path.slice(slash + 1)),
          slash > 0 ? h('span', { class: 'dir' }, f.path.slice(0, slash)) : null
        )
      })
    )
  }

  async function select(item: Item): Promise<void> {
    selected = item
    files = null
    render()
    const mine = ++filesToken
    try {
      const result = await api.stashFiles(item.root, item.stash.hash)
      if (mine !== filesToken) return
      files = result.files
    } catch (error) {
      if (mine !== filesToken) return
      files = errorMessage(error)
    }
    renderFiles()
  }

  async function act(dropAfter: boolean): Promise<void> {
    if (!selected) return
    const item = selected
    try {
      const result = await api.run(item.root, { kind: 'stashApply', hash: item.stash.hash, drop: dropAfter })
      host.banner(`${item.repo}: ${result.message}${result.warning ? `\n${result.warning}` : ''}`, result.ok ? (result.warning ? 'info' : 'success') : 'error')
    } catch (error) {
      host.banner(errorMessage(error), 'error')
    }
    host.changed()
    await refresh()
  }

  async function remove(): Promise<void> {
    if (!selected) return
    const item = selected
    const { text } = parseStashMessage(item.stash.message)
    if (!(await confirm('Drop Stash', `Delete the stash "${text || item.stash.message}" of ${item.repo}? Its changes cannot be restored afterwards.`, 'Drop', true))) return
    try {
      const result = await api.run(item.root, { kind: 'stashDrop', hash: item.stash.hash })
      host.banner(`${item.repo}: ${result.message}`, result.ok ? 'success' : 'error')
    } catch (error) {
      host.banner(errorMessage(error), 'error')
    }
    await refresh()
  }

  async function refresh(): Promise<void> {
    const mine = ++listToken
    const repos = host.repos()
    const next: Item[] = []
    const errors: string[] = []
    await Promise.all(
      repos.map(async (repo, order) => {
        try {
          const { stashes } = await api.stashes(repo.root)
          next.push(...stashes.map((stash) => ({ root: repo.root, repo: repo.name, stash, order })) as Item[])
        } catch (error) {
          errors.push(`${repo.name}: ${errorMessage(error)}`)
        }
      })
    )
    if (mine !== listToken) return
    const order = new Map(repos.map((r, i) => [r.root, i]))
    next.sort((a, b) => (order.get(a.root) ?? 0) - (order.get(b.root) ?? 0))
    items = next
    note = errors.length ? errors.join('\n') : null
    loadedOnce = true
    const keep = selected ? items.find((i) => same(selected, i)) : undefined
    const changed = !keep || !selected || keep.stash.hash !== selected.stash.hash
    selected = keep ?? null
    if (changed) files = null
    render()
    if (selected && files === null) void select(selected)
  }

  /** The workspace changed: forget everything, and let answers still on their way die. */
  function reset(): void {
    listToken++
    filesToken++
    items = []
    selected = null
    files = null
    note = null
    loadedOnce = false
    render()
  }

  render()
  return { el, refresh, reset }
}
