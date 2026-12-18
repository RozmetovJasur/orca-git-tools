// The check state of the commit tree: which changed files are ticked. Pure: no DOM, no requests.
import type { ChangedFile } from '../../shared/protocol.ts'

/** Where a file is listed: tracked changes, files git does not know yet, or merge conflicts. */
export type Group = 'changes' | 'unversioned' | 'conflicts'

export function groupOf(file: Pick<ChangedFile, 'status'>): Group {
  return file.status === 'U' ? 'conflicts' : file.status === '?' ? 'unversioned' : 'changes'
}

export interface RepoChecks {
  /** The group each file had in the last listing; a vanished file is forgotten. */
  groups: Map<string, Group>
  checked: Set<string>
}

export interface CheckState {
  repos: Map<string, RepoChecks>
}

export const newCheckState = (): CheckState => ({ repos: new Map() })

/**
 * Takes a new listing of one repository. A file seen before in the same group keeps what the person chose.
 * A new tracked file is checked only when every tracked file of the previous listing was checked (or there was none);
 * a new unversioned file stays unchecked, a conflicted file can never be checked.
 */
export function reconcile(state: CheckState, root: string, files: Pick<ChangedFile, 'path' | 'status'>[]): void {
  const prev = state.repos.get(root)
  let allTracked = true
  if (prev) {
    for (const [path, group] of prev.groups) {
      if (group === 'changes' && !prev.checked.has(path)) {
        allTracked = false
        break
      }
    }
  }
  const groups = new Map<string, Group>()
  const checked = new Set<string>()
  for (const file of files) {
    const group = groupOf(file)
    groups.set(file.path, group)
    if (group === 'conflicts') continue
    const before = prev?.groups.get(file.path)
    // Staged elsewhere, a file keeps its tick. Taken out of git (a rollback, git rm --cached), it loses it: that
    // was done to keep it out of the commit.
    if (before === 'changes' && group === 'unversioned') continue
    if (before !== undefined && before !== 'conflicts') {
      if (prev!.checked.has(file.path)) checked.add(file.path)
    } else if (group === 'changes' && allTracked) checked.add(file.path)
  }
  state.repos.set(root, { groups, checked })
}

export function isChecked(state: CheckState, root: string, path: string): boolean {
  return state.repos.get(root)?.checked.has(path) ?? false
}

/** Ticks or unticks `paths`; conflicted files and unknown paths are ignored. */
export function setChecked(state: CheckState, root: string, paths: Iterable<string>, value: boolean): void {
  const repo = state.repos.get(root)
  if (!repo) return
  for (const path of paths) {
    const group = repo.groups.get(path)
    if (!group || group === 'conflicts') continue
    if (value) repo.checked.add(path)
    else repo.checked.delete(path)
  }
}

export type Tri = 'all' | 'none' | 'some'

export const tri = (checked: number, total: number): Tri => (checked === 0 ? 'none' : checked === total ? 'all' : 'some')

/** Paths checked in one repository, in the order of `files`. */
export function checkedPaths(state: CheckState, root: string, files: Pick<ChangedFile, 'path'>[]): string[] {
  const repo = state.repos.get(root)
  return repo ? files.filter((f) => repo.checked.has(f.path)).map((f) => f.path) : []
}

/** Forgets repositories that are not in the workspace any more. */
export function keepOnly(state: CheckState, roots: Iterable<string>): void {
  const keep = new Set(roots)
  for (const root of [...state.repos.keys()]) if (!keep.has(root)) state.repos.delete(root)
}
