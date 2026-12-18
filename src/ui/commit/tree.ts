// Turns the changes of several repositories into the flat list of rows the commit tree shows. Pure.
import type { ChangedFile, ChangesResult } from '../../shared/protocol.ts'
import { buildFileTree, type DirNode } from '../filetree.ts'
import { groupOf, tri, type CheckState, type Group, type Tri } from './checks.ts'

export interface GroupData {
  group: Group
  files: ChangedFile[]
  tree: DirNode
}

export interface RepoView {
  root: string
  name: string
  branch: string | null
  changes: ChangesResult
  groups: GroupData[]
}

const ORDER: Group[] = ['conflicts', 'changes', 'unversioned']
export const GROUP_LABEL: Record<Group, string> = { conflicts: 'Conflicts', changes: 'Changes', unversioned: 'Unversioned Files' }

/** Splits a listing into its groups and builds the folder tree of each once; reuse it until the listing changes. */
export function buildRepoView(root: string, name: string, changes: ChangesResult): RepoView {
  const groups: GroupData[] = []
  for (const group of ORDER) {
    const files = changes.files.filter((f) => groupOf(f) === group)
    if (!files.length) continue
    const tree = buildFileTree(files.map((f) => f.path))
    groups.push({ group, files, tree })
  }
  return { root, name, branch: changes.head.branch, changes, groups }
}

export type Row =
  | { kind: 'repo'; id: string; depth: number; root: string; name: string; branch: string | null; count: number; tri: Tri; expanded: boolean; operation: ChangesResult['operation'] }
  | { kind: 'group'; id: string; depth: number; root: string; group: Group; label: string; count: number; tri: Tri; expanded: boolean; checkable: boolean }
  | { kind: 'dir'; id: string; depth: number; root: string; group: Group; path: string; name: string; count: number; tri: Tri; expanded: boolean; checkable: boolean }
  | { kind: 'file'; id: string; depth: number; root: string; group: Group; file: ChangedFile; checked: boolean; checkable: boolean }

export const repoId = (root: string) => `r\n${root}`
export const groupId = (root: string, group: Group) => `g\n${root}\n${group}`
export const dirId = (root: string, group: Group, path: string) => `d\n${root}\n${group}\n${path}`
export const fileId = (root: string, path: string) => `f\n${root}\n${path}`

/** Folded state is remembered per row id; unversioned groups start folded, everything else open. */
export const defaultExpanded = (id: string): boolean => !(id.startsWith('g\n') && id.endsWith('\nunversioned'))

function dirPaths(data: GroupData, dir: DirNode, into: string[] = []): string[] {
  for (const i of dir.files) into.push(data.files[i].path)
  for (const sub of dir.dirs) dirPaths(data, sub, into)
  return into
}

/** Every file path under a row (a file row gives itself); for toggling a whole folder, group or repository. */
export function rowPaths(view: RepoView | undefined, row: Row, value = false): { root: string; paths: string[] }[] {
  if (!view) return []
  if (row.kind === 'file') return [{ root: row.root, paths: [row.file.path] }]
  if (row.kind === 'repo') return [{ root: row.root, paths: view.groups.filter((g) => g.group === 'changes' || (!value && g.group === 'unversioned')).flatMap((g) => g.files.map((f) => f.path)) }]
  const data = view.groups.find((g) => g.group === row.group)
  if (!data) return []
  if (row.kind === 'group') return [{ root: row.root, paths: data.files.map((f) => f.path) }]
  const find = (dir: DirNode): DirNode | null => {
    if (dir.path === row.path) return dir
    for (const sub of dir.dirs) {
      if (row.path === sub.path || row.path.startsWith(`${sub.path}/`)) return find(sub)
    }
    return null
  }
  const dir = find(data.tree)
  return dir ? [{ root: row.root, paths: dirPaths(data, dir) }] : []
}

export interface FlattenOptions {
  views: RepoView[]
  checks: CheckState
  expansion: Map<string, boolean>
  /** Show a node per repository (only when there is more than one). */
  showRepos: boolean
}

/** The rows that are visible now: folded nodes hide their children (and are not walked row by row). */
export function flatten({ views, checks, expansion, showRepos }: FlattenOptions): Row[] {
  const rows: Row[] = []
  const expanded = (id: string, fallback: boolean) => expansion.get(id) ?? fallback
  for (const view of views) {
    const checked = checks.repos.get(view.root)?.checked ?? new Set<string>()
    let depth = 0
    if (showRepos) {
      // The box stands for the tracked changes; unversioned files count only once one of them is ticked.
      const listed = view.groups.filter((g) => g.group !== 'conflicts' && (g.group === 'changes' || g.files.some((f) => checked.has(f.path))))
      const total = listed.reduce((n, g) => n + g.files.length, 0)
      const ticked = listed.reduce((n, g) => n + g.files.reduce((m, f) => m + (checked.has(f.path) ? 1 : 0), 0), 0)
      const id = repoId(view.root)
      const open = expanded(id, true)
      rows.push({ kind: 'repo', id, depth: 0, root: view.root, name: view.name, branch: view.branch, count: view.changes.files.length, tri: tri(ticked, total), expanded: open, operation: view.changes.operation })
      if (!open) continue
      depth = 1
    }
    for (const data of view.groups) {
      const checkable = data.group !== 'conflicts'
      const count = (dir: DirNode): number => {
        let n = 0
        for (const i of dir.files) if (checked.has(data.files[i].path)) n++
        for (const sub of dir.dirs) n += count(sub)
        return n
      }
      const gid = groupId(view.root, data.group)
      const open = expanded(gid, data.group !== 'unversioned')
      rows.push({
        kind: 'group', id: gid, depth, root: view.root, group: data.group, label: GROUP_LABEL[data.group], count: data.files.length,
        tri: checkable ? tri(count(data.tree), data.files.length) : 'none', expanded: open, checkable
      })
      if (!open) continue
      const walk = (dir: DirNode, d: number) => {
        for (const sub of dir.dirs) {
          const id = dirId(view.root, data.group, sub.path)
          const subOpen = expanded(id, true)
          rows.push({ kind: 'dir', id, depth: d, root: view.root, group: data.group, path: sub.path, name: sub.name, count: sub.count, tri: checkable ? tri(count(sub), sub.count) : 'none', expanded: subOpen, checkable })
          if (subOpen) walk(sub, d + 1)
        }
        for (const i of dir.files) {
          const file = data.files[i]
          rows.push({ kind: 'file', id: fileId(view.root, file.path), depth: d, root: view.root, group: data.group, file, checked: checkable && checked.has(file.path), checkable })
        }
      }
      walk(data.tree, depth + 1)
    }
  }
  return rows
}

/** Every foldable row id in the views, for Expand all / Collapse all. */
export function foldableIds(views: RepoView[], showRepos: boolean): string[] {
  const ids: string[] = []
  for (const view of views) {
    if (showRepos) ids.push(repoId(view.root))
    for (const data of view.groups) {
      ids.push(groupId(view.root, data.group))
      const walk = (dir: DirNode) => {
        for (const sub of dir.dirs) {
          ids.push(dirId(view.root, data.group, sub.path))
          walk(sub)
        }
      }
      walk(data.tree)
    }
  }
  return ids
}
