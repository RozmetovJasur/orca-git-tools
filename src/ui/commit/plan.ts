// Decides what "Commit" would do and why it cannot. Pure.
import type { ChangesResult, Head } from '../../shared/protocol.ts'

export interface PlanRepo {
  root: string
  name: string
  head: Head
  operation: ChangesResult['operation']
  /** Tracked changes (not unversioned, not conflicts) and how many of them are checked. */
  tracked: number
  trackedChecked: number
  conflicts: number
  /** The checked paths, exactly as listed (tracked and unversioned). */
  checked: string[]
}

export interface CommitTarget {
  root: string
  name: string
  paths: string[]
  /** What was checked out when the files were listed. */
  expect: Head
  amend: boolean
}

export type CommitPlan = { ok: true; targets: CommitTarget[] } | { ok: false; reason: string }

const list = (names: string[]) => (names.length <= 2 ? names.join(' and ') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`)

/**
 * `amendRoot` is the repository to amend when no file is checked (the one the person pointed at, or the only one).
 * Every refusal says what to do, because it is shown as the tooltip of the disabled button.
 */
export function planCommit(repos: PlanRepo[], message: string, amend: boolean, amendRoot: string | null): CommitPlan {
  const withFiles = repos.filter((r) => r.checked.length > 0)
  const rebasing = withFiles.filter((r) => r.operation === 'rebase')
  if (rebasing.length) return { ok: false, reason: `A rebase is in progress in ${list(rebasing.map((r) => r.name))}: finish or abort it first, or uncheck its files.` }
  if (!message.trim()) return { ok: false, reason: 'Enter a commit message.' }
  let chosen = withFiles
  if (amend) {
    if (withFiles.length > 1) return { ok: false, reason: `Amend works in one repository, but files of ${list(withFiles.map((r) => r.name))} are checked. Check files of one.` }
    const one = withFiles[0] ?? repos.find((r) => r.root === amendRoot) ?? (repos.length === 1 ? repos[0] : undefined)
    if (!one) return { ok: false, reason: 'Select the repository whose last commit to amend.' }
    if (!one.head.hash) return { ok: false, reason: `${one.name} has no commit to amend.` }
    if (one.operation === 'rebase') return { ok: false, reason: `A rebase is in progress in ${one.name}.` }
    chosen = [one]
  } else if (!withFiles.length) {
    // A merge (or cherry-pick, revert) whose result equals HEAD has nothing to check: committing finishes it.
    const empty = repos.filter((r) => r.operation && r.operation !== 'rebase' && r.tracked === 0 && r.conflicts === 0)
    const finishing = empty.filter((r) => r.operation === 'merge')
    const pointless = empty.find((r) => r.operation !== 'merge')
    if (!finishing.length && pointless) return { ok: false, reason: `The ${pointless.operation} in ${pointless.name} has nothing to commit here: go on in a terminal with "git ${pointless.operation} --continue", or --skip when git says the commit is empty.` }
    if (!finishing.length) return { ok: false, reason: 'Check the files to commit.' }
    chosen = finishing
  }
  for (const r of chosen) {
    if (!r.operation || (amend && !r.checked.length)) continue
    if (r.conflicts > 0) return { ok: false, reason: `Resolve the ${r.conflicts} conflicted file${r.conflicts === 1 ? '' : 's'} in ${r.name} first.` }
    if (r.trackedChecked < r.tracked) return { ok: false, reason: `A ${r.operation} is in progress in ${r.name}: all its tracked changes must be committed together. Check every change in it.` }
  }
  return {
    ok: true,
    targets: chosen.map((r) => ({ root: r.root, name: r.name, paths: r.checked, expect: r.head, amend }))
  }
}

/** "3 files in 2 repositories". */
export function countLine(repos: Pick<PlanRepo, 'checked'>[]): string {
  const files = repos.reduce((n, r) => n + r.checked.length, 0)
  const m = repos.filter((r) => r.checked.length).length
  return `${files} file${files === 1 ? '' : 's'} in ${m} repositor${m === 1 ? 'y' : 'ies'}`
}
