// The details pane: the files of the selected commits by repository, and the file menu.
import type { FileChange } from '../shared/protocol.ts'
import { api, copyText, errorMessage } from './api.ts'
import { showBanner } from './banner.ts'
import { renderDetails, renderMany, renderPlaceholder, type DetailsHost, type FileGroup } from './details.ts'
import { openDiff } from './diff.ts'
import { h } from './dom.ts'
import { setHistory } from './logload.ts'
import { jumpTo, selectionByRoot } from './logrows.ts'
import { S, multi, prefs, repoOf, savePrefs } from './logstate.ts'
import { showMenu } from './menu.ts'
import { repoColorVar } from './repos.ts'

export const detailsPane = h('aside', { class: 'pane details' })

/** Opens the file's changes in their own editor tab; falls back to the in-frame viewer (no workspace, web client). */
async function showDiff(root: string, hash: string, files: FileChange[], index: number): Promise<void> {
  try {
    const result = await api.openDiffTab({ root, hash, files, index, ...(S.workspace ? { workspaceId: S.workspace.id } : {}) })
    if (result.ok) return
  } catch {
    // Fall through to the in-frame viewer.
  }
  openDiff({
    root,
    hash,
    files,
    index,
    mode: prefs.diffMode,
    wholeFile: prefs.diffWholeFile,
    onPrefs: (mode, wholeFile) => {
      prefs.diffMode = mode
      prefs.diffWholeFile = wholeFile
      savePrefs()
    }
  })
}

const groupLabel = (root: string) => {
  const repo = repoOf(root)
  return multi() && repo ? { label: repo.label, color: repoColorVar(repo.color) } : { label: null, color: null }
}

/** The commit a file group's diff starts from. */
const firstHash = new Map<string, string>()

const host: DetailsHost = {
  select: (root, hash) => void jumpTo(root, hash),
  openDiff: (group, index) => void showDiff(group.root, firstHash.get(group.root) ?? '', group.files, index),
  fileMenu: (event, group, index) => fileMenu(event, group, index),
  messageHeight: () => prefs.messageHeight,
  setMessageHeight: (px) => {
    prefs.messageHeight = px
    savePrefs()
  }
}

function fileMenu(event: MouseEvent, group: FileGroup, index: number): void {
  const file = group.files[index]
  showMenu(event.clientX, event.clientY, [
    { label: 'Show Diff', icon: 'details', run: () => host.openDiff(group, index) },
    { label: 'Show History', icon: 'refresh', run: () => setHistory({ root: group.root, path: file.path }) },
    { label: 'Open File', icon: 'file', disabled: file.status.startsWith('D'), hint: 'The file was deleted', run: () => void openFile(group.root, file.path) },
    'separator',
    { label: 'Copy Path', icon: 'copy', run: () => copyText(file.path) }
  ])
}

async function openFile(root: string, path: string): Promise<void> {
  try {
    const result = await api.openFile(root, path)
    if (!result.ok) showBanner(result.reason ?? 'Could not open the file.', 'error')
  } catch (error) {
    showBanner(errorMessage(error), 'error')
  }
}

let timer: ReturnType<typeof setTimeout> | undefined
let token = 0

export function updateDetails(): void {
  clearTimeout(timer)
  if (!prefs.details) return
  const groups = selectionByRoot()
  const total = [...groups.values()].reduce((n, rows) => n + rows.length, 0)
  if (!S.workspace || !total) {
    renderPlaceholder(detailsPane, S.workspace ? 'Select a commit to see its details.' : '')
    return
  }
  const mine = ++token
  const epoch = S.epoch
  const repoInfo = (root: string) => {
    const repo = repoOf(root)
    return repo ? { label: repo.label, color: repoColorVar(repo.color) } : null
  }
  if (total > 1) {
    const rows = [...groups.values()].flat()
    for (const [root, list] of groups) firstHash.set(root, list[0].hash)
    const tooMany = total > 200 ? 'Select at most 200 commits to see the files they changed.' : null
    renderMany(detailsPane, rows, tooMany, host, repoInfo)
    if (tooMany) return
    timer = setTimeout(async () => {
      const result = await Promise.all(
        [...groups].map(async ([root, list]): Promise<FileGroup | string> => {
          try {
            const { files, moreFiles } = await api.selectionFiles(root, list.map((r) => r.hash))
            return { root, ...groupLabel(root), files, note: '(in the selected commits)', more: moreFiles }
          } catch (error) {
            return `${repoOf(root)?.label ?? root}: ${errorMessage(error)}`
          }
        })
      )
      if (mine !== token || epoch !== S.epoch) return
      const errors = result.filter((r): r is string => typeof r === 'string')
      const ok = result.filter((r): r is FileGroup => typeof r !== 'string')
      renderMany(detailsPane, rows, errors.length && !ok.length ? errors.join('\n') : ok, host, repoInfo)
    }, 150)
    return
  }
  const [[root, [row]]] = [...groups]
  timer = setTimeout(async () => {
    try {
      const details = await api.details(root, row.hash)
      if (mine !== token || epoch !== S.epoch) return
      firstHash.set(root, details.hash)
      renderDetails(detailsPane, root, details, { root, ...groupLabel(root), files: details.files, note: details.parents.length > 1 ? '(vs. first parent)' : null, more: details.moreFiles }, host)
    } catch (error) {
      if (mine === token && epoch === S.epoch) renderPlaceholder(detailsPane, errorMessage(error))
    }
  }, 80)
}
