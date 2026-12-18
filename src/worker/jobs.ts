// Actions run in the background: a hook or a push may take longer than one request of a page may.
import { randomUUID } from 'node:crypto'
import type { ActionResult, JobStatus } from '../shared/protocol.ts'

interface Job {
  status: JobStatus
  abort: AbortController
  listeners: Set<() => void>
}

const jobs = new Map<string, Job>()
const KEEP_MS = 30 * 60_000
const MAX_WAIT_MS = 20_000

/** The last action queued per repository: two of them never change one repository at the same time. */
const tails = new Map<string, Promise<unknown>>()

export function startJob(key: string, run: (signal: AbortSignal) => Promise<ActionResult>): string {
  const id = randomUUID()
  const job: Job = { status: { id, state: 'running', result: null, error: null }, abort: new AbortController(), listeners: new Set() }
  jobs.set(id, job)
  const work = async () => {
    const { status, abort } = job
    try {
      if (abort.signal.aborted) status.state = 'cancelled'
      else {
        const result = await run(abort.signal)
        // Cancelled too late: what was done is reported as done.
        status.state = !result.ok && abort.signal.aborted ? 'cancelled' : 'done'
        status.result = status.state === 'done' ? result : null
      }
    } catch (error) {
      status.state = abort.signal.aborted ? 'cancelled' : 'failed'
      status.error = error instanceof Error ? error.message : String(error)
    }
    for (const listener of job.listeners) listener()
    job.listeners.clear()
    setTimeout(() => jobs.delete(id), KEEP_MS).unref()
  }
  const tail = (tails.get(key) ?? Promise.resolve()).then(work)
  tails.set(key, tail)
  void tail.then(() => tails.get(key) === tail && tails.delete(key))
  return id
}

export function waitJob(id: unknown, waitMs: unknown): Promise<JobStatus> {
  const job = jobs.get(String(id))
  if (!job) return Promise.reject(new Error('This action is no longer known. Refresh to see the state of the repository.'))
  const snapshot = () => ({ ...job.status })
  if (job.status.state !== 'running') return Promise.resolve(snapshot())
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer)
      job.listeners.delete(done)
      resolve(snapshot())
    }
    const timer = setTimeout(done, Math.min(MAX_WAIT_MS, Math.max(0, Number(waitMs) || 0)))
    job.listeners.add(done)
  })
}

export function cancelJob(id: unknown): boolean {
  const job = jobs.get(String(id))
  if (!job || job.status.state !== 'running') return false
  job.abort.abort()
  return true
}

/** Cancels everything and resolves when the running actions have ended. */
export async function cancelAllJobs(): Promise<void> {
  for (const job of jobs.values()) job.abort.abort()
  await Promise.all(tails.values())
}
