import type { CommitDetails, FileChange } from '../shared/protocol.ts'
import { h, icon } from './dom.ts'
import { buildFileTree, type DirNode } from './filetree.ts'
import { fullDate, shortHash, STATUS_NAMES } from './format.ts'
import type { LogRow } from './repos.ts'

const INDENT = 16
const BRANCHES_SHOWN = 5
/** Folders the user folded, by repository and path; kept while moving between commits. */
const foldedDirs = new Set<string>()

/** The files one repository contributes to the selection. */
export interface FileGroup {
  root: string
  /** The repository's name for its root node; null shows the files without one (a single repository). */
  label: string | null
  /** CSS colour of the repository square. */
  color: string | null
  files: FileChange[]
  note: string | null
  /** Changed files left out because there are too many. */
  more?: number
}

export interface DetailsHost {
  select(root: string, hash: string): void
  /** Shows the changes of `group.files[index]`. */
  openDiff(group: FileGroup, index: number): void
  fileMenu(event: MouseEvent, group: FileGroup, index: number): void
  messageHeight(): number
  setMessageHeight(px: number): void
}

export function renderPlaceholder(container: HTMLElement, text: string): void {
  container.replaceChildren(h('div', { class: 'section muted placeholder' }, text))
}

/** Files on top, the message below, a splitter between: each scrolls on its own. */
function layout(container: HTMLElement, top: HTMLElement, bottom: HTMLElement, host: DetailsHost): void {
  const lower = h('div', { class: 'd-bottom', style: `height:${host.messageHeight()}px` }, bottom)
  const splitter = h('div', { class: 'splitter details-inner', role: 'separator', 'aria-orientation': 'horizontal' })
  splitter.addEventListener('mousedown', (event) => {
    event.preventDefault()
    const startY = event.clientY
    const startHeight = lower.getBoundingClientRect().height
    const max = Math.max(60, container.clientHeight - 80)
    const move = (e: MouseEvent) => {
      const px = Math.max(40, Math.min(max, startHeight - (e.clientY - startY)))
      lower.style.height = `${px}px`
      host.setMessageHeight(px)
    }
    const up = () => {
      removeEventListener('mousemove', move)
      removeEventListener('mouseup', up)
    }
    addEventListener('mousemove', move)
    addEventListener('mouseup', up)
  })
  container.replaceChildren(h('div', { class: 'd-top' }, top), splitter, lower)
}

/** The changed files, grouped by repository when there is a root label, as foldable folder trees. */
function filesSection(groups: FileGroup[], host: DetailsHost): HTMLElement {
  const total = groups.reduce((n, g) => n + g.files.length, 0)
  const notes = [...new Set(groups.map((g) => g.note).filter(Boolean))]
  const folders: { key: string; row: HTMLElement; children: HTMLElement }[] = []
  const setFolded = (folder: (typeof folders)[number], folded: boolean) => {
    if (folded) foldedDirs.add(folder.key)
    else foldedDirs.delete(folder.key)
    folder.row.classList.toggle('folded', folded)
    folder.row.setAttribute('aria-expanded', String(!folded))
    folder.children.hidden = folded
  }
  const makeFolder = (key: string, row: HTMLElement, children: HTMLElement) => {
    const folder = { key, row, children }
    folders.push(folder)
    const toggle = () => setFolded(folder, !foldedDirs.has(key))
    row.addEventListener('click', toggle)
    row.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') toggle()
      else if (event.key === 'ArrowLeft') setFolded(folder, true)
      else if (event.key === 'ArrowRight') setFolded(folder, false)
      else return
      event.preventDefault()
    })
    setFolded(folder, foldedDirs.has(key))
  }
  const renderGroup = (group: FileGroup, baseDepth: number): HTMLElement[] => {
    const fileRow = (index: number, depth: number) => {
      const f = group.files[index]
      const letter = f.status[0] ?? 'M'
      return h(
        'div',
        {
          class: `file openable st-${letter}`,
          style: `padding-left:${depth * INDENT + 18}px`,
          tabindex: '0',
          dataset: { path: f.path },
          title: `${STATUS_NAMES[letter] ?? f.status}: ${f.oldPath ? `${f.oldPath} → ` : ''}${f.path}\nDouble-click to show the changes`,
          ondblclick: () => host.openDiff(group, index),
          oncontextmenu: (event: MouseEvent) => {
            event.preventDefault()
            host.fileMenu(event, group, index)
          },
          onkeydown: (event: KeyboardEvent) => {
            if (event.key !== 'Enter') return
            event.preventDefault()
            host.openDiff(group, index)
          }
        },
        icon('file'),
        h('span', { class: 'name' }, f.path.slice(f.path.lastIndexOf('/') + 1)),
        h('span', { class: 'status-letter' }, letter)
      )
    }
    const renderDir = (dir: DirNode, depth: number): HTMLElement[] => [
      ...dir.dirs.map((sub) => {
        const children = h('div', { class: 'dir-children' }, ...renderDir(sub, depth + 1))
        const row = h(
          'div',
          { class: 'file folder', style: `padding-left:${depth * INDENT}px`, tabindex: '0', title: sub.path },
          icon('chevronDown', 'twisty'),
          icon('folder'),
          h('span', { class: 'name' }, sub.name),
          h('span', { class: 'count' }, `${sub.count} file${sub.count === 1 ? '' : 's'}`)
        )
        makeFolder(`${group.root}\u0000${sub.path}`, row, children)
        return h('div', null, row, children)
      }),
      ...dir.files.map((index) => fileRow(index, depth))
    ]
    const rows = renderDir(buildFileTree(group.files.map((f) => f.path)), baseDepth)
    if (group.more) rows.push(h('div', { class: 'muted more-files', style: `padding-left:${baseDepth * INDENT + 18}px` }, `… and ${group.more} more file${group.more === 1 ? '' : 's'}`))
    if (group.label === null) return rows
    const children = h('div', { class: 'dir-children' }, ...rows)
    const row = h(
      'div',
      { class: 'file folder repo-root', tabindex: '0', title: group.root, dataset: { root: group.root } },
      icon('chevronDown', 'twisty'),
      h('span', { class: 'swatch', style: `background:${group.color}` }),
      h('span', { class: 'name' }, group.label),
      h('span', { class: 'count' }, `${group.files.length} file${group.files.length === 1 ? '' : 's'}`)
    )
    makeFolder(`${group.root}\u0000`, row, children)
    return [h('div', null, row, children)]
  }
  const rows = groups.flatMap((g) => renderGroup(g, g.label === null ? 0 : 1))
  const foldAll = (folded: boolean) => folders.forEach((folder) => setFolded(folder, folded))
  const treeTools = folders.length
    ? h(
        'span',
        { class: 'files-tools' },
        h('button', { class: 'tool', title: 'Expand all', 'aria-label': 'Expand all', onclick: () => foldAll(false) }, icon('expandAll')),
        h('button', { class: 'tool', title: 'Collapse all', 'aria-label': 'Collapse all', onclick: () => foldAll(true) }, icon('collapseAll'))
      )
    : null
  return h(
    'div',
    { class: 'section files-section' },
    h('div', { class: 'files-title' }, `${total} file${total === 1 ? '' : 's'} changed`, notes.length ? h('span', { class: 'muted' }, notes.join(' ')) : null, treeTools),
    ...(rows.length ? rows : [h('div', { class: 'muted' }, 'No changes')])
  )
}

/** Several commits: the files they changed together by repository, then the commits. `groups` is a message while loading. */
export function renderMany(container: HTMLElement, commits: LogRow[], groups: FileGroup[] | string | null, host: DetailsHost, repoOf: (root: string) => { label: string; color: string } | null): void {
  layout(
    container,
    Array.isArray(groups) ? filesSection(groups, host) : h('div', { class: 'section muted' }, groups ?? 'Loading the changed files…'),
    h(
      'div',
      { class: 'section' },
      h('div', { class: 'subject' }, `${commits.length} commits selected`),
      ...commits.slice(0, 50).map((c) => {
        const repo = repoOf(c.root)
        return h(
          'div',
          { class: 'file openable', title: `${c.hash}\nClick to select only this commit`, onclick: () => host.select(c.root, c.hash) },
          repo ? h('span', { class: 'swatch', style: `background:${repo.color}`, title: repo.label }) : null,
          h('span', { class: 'mono muted' }, shortHash(c.hash)),
          h('span', { class: 'name' }, c.subject)
        )
      }),
      commits.length > 50 ? h('div', { class: 'muted' }, `… and ${commits.length - 50} more`) : null
    ),
    host
  )
}

export function renderDetails(container: HTMLElement, root: string, d: CommitDetails, group: FileGroup, host: DetailsHost): void {
  const [subject, ...rest] = d.message.split('\n')
  const body = rest.join('\n').replace(/^\s*\n/, '')
  const parents = d.parents.map((p, i) =>
    h('span', null, i ? ', ' : '', h('a', { class: 'hash-link mono', title: p, onclick: () => host.select(root, p) }, shortHash(p)))
  )
  const branches = h('div', { class: 'branches-line' })
  if (!d.branches.length) branches.append(h('span', { class: 'muted' }, 'Not in any branch'))
  else {
    let all = false
    const draw = () => {
      const shown = all ? d.branches : d.branches.slice(0, BRANCHES_SHOWN)
      branches.replaceChildren(
        ...[h('span', { class: 'muted' }, `In ${d.branches.length}${d.branches.length >= 50 ? '+' : ''} branch${d.branches.length === 1 ? '' : 'es'}: `),
        shown.join(', '),
        d.branches.length > BRANCHES_SHOWN
          ? h('span', null, all ? ' ' : ', … ', h('a', { class: 'hash-link show-all', onclick: () => ((all = !all), draw()) }, all ? 'Show less' : 'Show all'))
          : null].filter((x): x is string | HTMLElement => x !== null)
      )
    }
    draw()
  }
  layout(
    container,
    filesSection([group], host),
    h(
      'div',
      { class: 'section' },
      h('div', { class: 'subject' }, subject),
      body ? h('div', { class: 'body' }, body) : null,
      h(
        'div',
        { class: 'meta' },
        h('div', null, h('span', { class: 'mono' }, shortHash(d.hash)), ' ', h('span', { class: 'muted' }, 'by'), ' ', h('strong', null, d.author), ' ', h('span', { class: 'muted' }, `<${d.email}>`)),
        h('div', { class: 'muted' }, `on ${fullDate(d.authorTime)}`),
        d.committer !== d.author || d.commitTime !== d.authorTime
          ? h('div', { class: 'muted' }, `committed by ${d.committer} on ${fullDate(d.commitTime)}`)
          : null,
        parents.length ? h('div', null, h('span', { class: 'muted' }, parents.length > 1 ? 'Parents: ' : 'Parent: '), ...parents) : null,
        h('div', { class: 'mono muted', style: 'user-select:text' }, d.hash)
      ),
      branches
    ),
    host
  )
}
