// Merging the logs of several repositories into one list, newest first.

export interface Source<T extends { commitTime: number }> {
  /** Which repository the rows belong to. */
  id: string
  /** Loaded rows, in the repository's own order. */
  rows: T[]
  /** The repository has more rows than are loaded (an unloaded repository counts as having more). */
  hasMore: boolean
  /** The repository failed to load: it contributes nothing and never holds the others back. */
  failed?: boolean
}

export interface Merged<T extends { commitTime: number }> {
  rows: { id: string; row: T }[]
  /** Repositories that ran out of loaded rows while having more: the merge stops until they load another page. */
  needs: string[]
  /** Rows loaded but not shown yet because a repository in `needs` could still hold newer ones. */
  hidden: number
}

/**
 * k-way merge by `commitTime`, newest first. Each repository keeps its own order (a commit
 * with a skewed clock never jumps ahead of its own parents); ties go to the earlier source.
 * Rows are never shown beyond the point where a repository that still has more has run out of
 * loaded rows, because its next rows could be newer than anything after that point.
 */
export function mergeSources<T extends { commitTime: number }>(sources: Source<T>[]): Merged<T> {
  const live = sources.filter((s) => !s.failed)
  const next = live.map(() => 0)
  const rows: Merged<T>['rows'] = []
  let needs: string[] = []
  for (;;) {
    needs = live.filter((s, i) => next[i] >= s.rows.length && s.hasMore).map((s) => s.id)
    if (needs.length) break
    let best = -1
    for (let i = 0; i < live.length; i++) {
      if (next[i] >= live[i].rows.length) continue
      if (best < 0 || live[i].rows[next[i]].commitTime > live[best].rows[next[best]].commitTime) best = i
    }
    if (best < 0) break
    rows.push({ id: live[best].id, row: live[best].rows[next[best]++] })
  }
  const hidden = live.reduce((n, s, i) => n + s.rows.length - next[i], 0)
  return { rows, needs, hidden }
}
