// Per-repository state helpers: colours, labels, merged branch lists and the filter each repository gets.
import type { BranchRef, CommitRow, LogFilter, RefsResult, RepoInfo } from '../shared/protocol.ts'

/** Distinct repository colours (--rc0 …), readable on dark and light themes. */
export const REPO_COLORS = 10
export const repoColorVar = (index: number) => `var(--rc${index % REPO_COLORS})`

/** The filter the log bar edits: a log filter without `follow`, plus the repositories to show. */
export interface UiFilter extends Omit<LogFilter, 'follow'> {
  /** Roots of the repositories to show; empty means all. */
  repos?: string[]
}

export interface RepoState {
  info: RepoInfo
  /** Short unique name for chips and tooltips. */
  label: string
  /** Index into the repository colours. */
  color: number
  refs: RefsResult | null
  refsError: string | null
}

/** A commit row of the merged log. */
export interface LogRow extends CommitRow {
  root: string
  /** root + hash: the same commit in two clones is two rows. */
  key: string
}

export const rowKey = (root: string, hash: string) => `${root}\u0000${hash}`

export const headOf = (repo: RepoState) => repo.refs?.head ?? repo.info.head
export const operationOf = (repo: RepoState) => repo.refs?.operation ?? repo.info.operation

/** Keeps the colour a repository already has; a new one takes the lowest colour no other repository uses. */
export function assignColors(previous: Map<string, number>, roots: string[]): Map<string, number> {
  const next = new Map<string, number>()
  const used = new Set<number>()
  for (const root of roots) {
    const color = previous.get(root)
    if (color !== undefined && !used.has(color)) {
      next.set(root, color)
      used.add(color)
    }
  }
  let candidate = 0
  for (const root of roots) {
    if (next.has(root)) continue
    while (used.has(candidate) && used.size < REPO_COLORS) candidate++
    const color = used.size < REPO_COLORS ? candidate : next.size % REPO_COLORS
    next.set(root, color)
    used.add(color)
  }
  return next
}

/** Unique short names: the repository name, or its relative path when two share a name. */
export function repoLabels(repos: { root: string; name: string; rel: string }[]): string[] {
  const counts = new Map<string, number>()
  for (const r of repos) counts.set(r.name, (counts.get(r.name) ?? 0) + 1)
  return repos.map((r) => ((counts.get(r.name) ?? 0) > 1 ? r.rel || r.root : r.name))
}

export interface MergedRef {
  name: string
  full: string
  kind: 'local' | 'remote' | 'tag'
  /** Roots of the repositories that have it, in repository order. */
  roots: string[]
  hashes: Record<string, string>
  upstream?: string
}

export interface MergedRefs {
  /** Roots whose HEAD points at a commit. */
  head: string[]
  locals: MergedRef[]
  remotes: MergedRef[]
  tags: MergedRef[]
  users: string[]
  me: string[]
  /** Repositories whose refs are loaded: a ref in fewer of them is listed with its repositories. */
  total: number
}

/** One entry per ref name across the repositories. */
export function mergeRefs(entries: { root: string; refs: RefsResult | null }[]): MergedRefs {
  const loaded = entries.filter((e): e is { root: string; refs: RefsResult } => e.refs !== null)
  const pick = (kind: MergedRef['kind'], list: (r: RefsResult) => BranchRef[]): MergedRef[] => {
    const byFull = new Map<string, MergedRef>()
    for (const { root, refs } of loaded) {
      for (const ref of list(refs)) {
        let merged = byFull.get(ref.full)
        if (!merged) byFull.set(ref.full, (merged = { name: ref.name, full: ref.full, kind, roots: [], hashes: {} }))
        merged.roots.push(root)
        merged.hashes[root] = ref.hash
        if (ref.upstream && !merged.upstream) merged.upstream = ref.upstream
      }
    }
    const all = [...byFull.values()]
    return loaded.length > 1 ? all.sort((a, b) => a.name.localeCompare(b.name)) : all
  }
  const users: string[] = []
  const me: string[] = []
  for (const { refs } of loaded) {
    for (const user of refs.users) if (!users.includes(user)) users.push(user)
    if (refs.me && !me.includes(refs.me)) me.push(refs.me)
  }
  return {
    head: loaded.filter((e) => e.refs.head.hash).map((e) => e.root),
    locals: pick('local', (r) => r.locals),
    remotes: pick('remote', (r) => r.remotes),
    tags: pick('tag', (r) => r.tags),
    users,
    me,
    total: loaded.length
  }
}

const present = (value: unknown) => value !== undefined && value !== '' && !(Array.isArray(value) && !value.length)

/**
 * The log filter for one repository, or null when the repository shows nothing: it is switched off by the
 * Repository filter, is not the one a file history belongs to, or has none of the chosen branches.
 * No key holds undefined (the host bridge takes plain JSON only).
 */
export function repoFilter(
  root: string,
  filter: UiFilter,
  refs: RefsResult | null,
  history: { root: string; path: string } | null
): LogFilter | null {
  if (filter.repos?.length && !filter.repos.includes(root)) return null
  if (history && history.root !== root) return null
  const out: LogFilter = {}
  if (present(filter.text)) out.text = filter.text
  if (filter.regex) out.regex = true
  if (filter.matchCase) out.matchCase = true
  if (present(filter.users)) out.users = filter.users
  if (filter.since) out.since = filter.since
  if (filter.until) out.until = filter.until
  if (present(filter.paths) && !history) out.paths = filter.paths
  const chosen = filter.branches ?? []
  if (chosen.length) {
    let keep = chosen
    if (refs) {
      const known = new Set([...refs.locals, ...refs.remotes, ...refs.tags].map((r) => r.full))
      keep = chosen.filter((b) => (b === 'HEAD' ? Boolean(refs.head.hash) : known.has(b)))
      if (!keep.length) return null
    }
    out.branches = keep
  }
  if (history) out.follow = history.path
  return out
}

/** Merged rows as graph input: keyed by root + hash so clones never share lanes. */
export const graphInputs = (rows: LogRow[]) =>
  rows.map((row) => ({ hash: row.key, parents: row.parents.map((p) => rowKey(row.root, p)) }))

/** Rows of a log page that count towards `skip` of the next page: an `extra` row (a hash search hit) does not. */
export const pageSkip = (rows: { extra?: boolean }[]) => rows.reduce((n, r) => n + (r.extra ? 0 : 1), 0)

/** Appends a page to the rows loaded so far, leaving out commits already there. */
export function joinPage<T extends { hash: string }>(rows: T[], page: T[]): T[] {
  const known = new Set(rows.map((r) => r.hash))
  return rows.concat(page.filter((c) => !known.has(c.hash)))
}
