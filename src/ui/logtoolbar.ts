// Toolbar actions for all shown repositories: the status chip, Fetch, Pull and Push.
import { errorMessage } from './api.ts'
import { showBanner } from './banner.ts'
import { askPull } from './dialogs.ts'
import { h, icon } from './dom.ts'
import { shortHash } from './format.ts'
import { noteHeads, runJobs } from './logact.ts'
import { refreshRepos } from './logload.ts'
import { jumpTo } from './logrows.ts'
import { S, prefs, savePrefs, shownRepos } from './logstate.ts'
import { headOf, operationOf, repoColorVar } from './repos.ts'
import { pushFlow } from './push.ts'

export const fetchButton = h('button', { class: 'tool', title: 'Fetch all remotes' }, icon('fetch'))
export const pullButton = h('button', { class: 'tool', title: 'Pull…' }, icon('pull'))
export const pushButton = h('button', { class: 'tool', title: 'Push…' }, icon('push'))
export const statusChip = h('button', { class: 'status-chip', hidden: true })

const count = (n: number) => (n > 99 ? '99+' : String(n))

/** The toolbar chip: the current branch (or how many differ), commits to pull ↙ / push ↗ summed, and any operation in progress. */
export function renderStatus(): void {
  const repos = shownRepos().filter((r) => headOf(r).hash)
  statusChip.hidden = !repos.length
  if (!repos.length) return
  const names = [...new Set(repos.map((r) => headOf(r).branch))]
  const behind = repos.reduce((n, r) => n + (r.refs?.status.behind ?? 0), 0)
  const ahead = repos.reduce((n, r) => n + (r.refs?.status.ahead ?? 0), 0)
  const operations = repos.map(operationOf).filter(Boolean) as string[]
  const first = headOf(repos[0])
  const text =
    names.length === 1
      ? (names[0] ?? `detached at ${shortHash(first.hash!)}`)
      : `${names.length} branches`
  statusChip.replaceChildren()
  statusChip.append(
    icon('branch'),
    h('span', { class: 'status-name' }, text),
    ...(behind ? [h('span', { class: 'behind' }, `↙${count(behind)}`)] : []),
    ...(ahead ? [h('span', { class: 'ahead' }, `↗${count(ahead)}`)] : []),
    ...(operations.length ? [h('span', { class: 'operation' }, operations[0].toUpperCase())] : [])
  )
  statusChip.title = repos
    .map((r) => {
      const head = headOf(r)
      const status = r.refs?.status
      const where = head.branch
        ? status?.upstream
          ? `${head.branch} tracks ${status.upstream}: ${status.ahead} to push, ${status.behind} to pull`
          : `${head.branch} tracks no remote branch`
        : `detached at ${shortHash(head.hash!)}`
      const operation = operationOf(r)
      return `${repos.length > 1 ? `${r.label}: ` : `${r.info.root}\n`}${where}${operation ? ` (${operation} in progress)` : ''}`
    })
    .concat(['Click to select the current commit'])
    .join('\n')
  const shown = shownRepos()
  pushButton.disabled = !shown.some((r) => headOf(r).branch)
  pushButton.title = shown.length === 1 && headOf(shown[0]).branch ? `Push ${headOf(shown[0]).branch}…` : pushButton.disabled ? 'Check out a branch to push it' : 'Push…'
  pullButton.disabled = !shown.some((r) => headOf(r).branch)
}

statusChip.addEventListener('click', () => {
  const repo = shownRepos().find((r) => headOf(r).hash)
  if (repo) void jumpTo(repo.info.root, headOf(repo).hash!)
})

export async function fetchAll(): Promise<void> {
  const repos = shownRepos()
  if (!repos.length) return
  noteHeads()
  await runJobs(repos.map((r) => ({ root: r.info.root, action: { kind: 'fetch' as const } })), 'Fetching…', { cancel: true })
}

export async function pullAll(): Promise<void> {
  noteHeads()
  const epoch = S.epoch
  const candidates = shownRepos().filter((r) => headOf(r).branch && r.refs?.status.upstream)
  if (!candidates.length) {
    showBanner('No repository has a branch that tracks a remote branch to pull.', 'info')
    return
  }
  const choice = await askPull(
    candidates.map((r) => ({
      root: r.info.root,
      label: r.label,
      color: repoColorVar(r.color),
      branch: headOf(r).branch!,
      upstream: r.refs!.status.upstream!,
      behind: r.refs!.status.behind
    })),
    prefs.pullMode
  )
  // The workspace changed while the dialog was open: its repositories are no longer on screen.
  if (!choice || epoch !== S.epoch) return
  prefs.pullMode = choice.mode
  savePrefs()
  await runJobs(choice.roots.map((root) => ({ root, action: { kind: 'pull' as const, mode: choice.mode } })), 'Pulling…', { cancel: true })
}

export async function pushAll(): Promise<void> {
  noteHeads()
  const repos = shownRepos()
  let summary
  try {
    summary = await pushFlow(repos.map((r) => ({ ...r.info, head: headOf(r) })))
  } catch (error) {
    showBanner(errorMessage(error), 'error')
    return
  }
  if (!summary) return
  showBanner(summary.message, summary.ok ? 'success' : 'error', [], !summary.ok)
  await refreshRepos(repos.map((r) => r.info.root))
}

fetchButton.addEventListener('click', () => void fetchAll())
pullButton.addEventListener('click', () => void pullAll())
pushButton.addEventListener('click', () => void pushAll())
