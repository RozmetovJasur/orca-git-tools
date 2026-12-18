// Running actions: one repository or several in parallel, with a busy overlay, a summary banner and a refresh of what changed.
import type { ActionRequest, ActionResult, Head } from '../shared/protocol.ts'
import { api, errorMessage } from './api.ts'
import { showBanner } from './banner.ts'
import { busy } from './dialogs.ts'
import { shortHash } from './format.ts'
import { refreshRepos } from './logload.ts'
import { repoOf, multi, S } from './logstate.ts'
import { headOf } from './repos.ts'

export interface Job {
  root: string
  action: ActionRequest
  /** The HEAD this is for; by default the one noted by noteHeads. */
  expect?: Head
}

/** HEAD of every repository as it was on screen when the user opened a menu or pressed a button. */
let seen = new Map<string, Head>()

/**
 * Call when an interaction starts. The log refreshes itself behind an open menu or dialog: an action
 * must still be for what the user was looking at, so the worker can refuse it when that has changed.
 */
export function noteHeads(): void {
  seen = new Map(S.repos.map((repo) => [repo.info.root, { ...headOf(repo) }]))
}

export interface JobResult {
  root: string
  result: ActionResult
}

export interface RunOptions {
  /** Offer a Cancel button (fetch, pull, push). */
  cancel?: boolean
  /** A refusal that only needs force is not reported: the caller asks about forcing. */
  quietNeedsForce?: boolean
}

const UNDOABLE = new Set<ActionRequest['kind']>(['cherryPick', 'revert', 'reset', 'squash', 'fixup', 'drop', 'reword', 'rebase'])

/** How to put HEAD back: a mixed reset leaves files that --keep refuses to overwrite, so it is undone with mixed; the rest with keep. */
export const undoMode = (action: ActionRequest): 'mixed' | 'keep' => (action.kind === 'reset' && action.mode === 'mixed' ? 'mixed' : 'keep')

export const labelOf = (root: string) => repoOf(root)?.label ?? root

/** Runs the jobs in parallel (a failure never stops the others), reports one summary and refreshes the repositories involved. */
export async function runJobs(jobs: Job[], progress: string, options: RunOptions = {}): Promise<JobResult[]> {
  const expected = seen
  const cancels: (() => void)[] = []
  let cancelled = false
  const done = busy(
    progress,
    options.cancel
      ? () => {
          cancelled = true
          for (const cancel of cancels) cancel()
        }
      : undefined
  )
  let results: JobResult[]
  try {
    results = await Promise.all(
      jobs.map(async (job): Promise<JobResult> => {
        try {
          const result = await api.run(job.root, job.action, job.expect ?? expected.get(job.root), (cancel) => {
            cancels.push(cancel)
            if (cancelled) cancel()
          })
          return { root: job.root, result }
        } catch (error) {
          return { root: job.root, result: { ok: false, message: errorMessage(error) } }
        }
      })
    )
  } finally {
    done()
  }
  // A refusal the caller handles itself (needs force) is not reported here.
  const shown = options.quietNeedsForce ? results.filter((r) => !r.result.needsForce) : results
  if (shown.length) report(shown, jobs)
  await refreshRepos(jobs.map((j) => j.root))
  return results
}

/** One action on one repository; resolves to its result. */
export async function act(root: string, action: ActionRequest, progress: string, options: RunOptions = {}): Promise<ActionResult> {
  const [only] = await runJobs([{ root, action }], progress, options)
  return only.result
}

/** Plain summary of several results, one line per repository. */
export function summarize(results: JobResult[]): { text: string; ok: boolean; warning: boolean } {
  const failed = results.filter((r) => !r.result.ok)
  const lines = results.map((r) => {
    const message = r.result.message.trim().split('\n')[0]
    return `${labelOf(r.root)}: ${r.result.ok ? message : `failed. ${message}`}${r.result.warning ? `\n    Note: ${r.result.warning}` : ''}`
  })
  const head = failed.length ? `Failed in ${failed.length} of ${results.length} repositories.` : null
  return { text: [head, ...lines].filter(Boolean).join('\n'), ok: !failed.length, warning: results.some((r) => r.result.warning) }
}

function report(results: JobResult[], jobs: Job[]): void {
  if (results.length === 1) {
    const { root, result } = results[0]
    const action = jobs.find((j) => j.root === root)!.action
    if (result.ok) {
      const previous = result.previousHead
      const undo =
        previous && UNDOABLE.has(action.kind)
          ? [{ label: 'Undo', run: () => void runJobs([{ root, action: { kind: 'reset', hash: previous, mode: undoMode(action) }, expect: result.head }], 'Undoing…').then(([{ result: r }]) => r.ok && showBanner(`Restored HEAD to ${shortHash(previous)}.`, 'success')) }]
          : []
      const where = multi() ? ` (${labelOf(root)})` : ''
      if (result.warning) showBanner(`${result.message}${where}\n${result.warning}`, 'info', undo, true)
      else showBanner(`${result.message}${where}`, 'success', undo)
    } else {
      showBanner(multi() ? `${labelOf(root)}: ${result.message}` : result.message, 'error')
    }
    return
  }
  const summary = summarize(results)
  showBanner(summary.text, summary.ok ? (summary.warning ? 'info' : 'success') : 'error', [], summary.warning || !summary.ok)
}
