// Thin typed wrapper over the frame's `window.orca` (no Node, no network in a frame).
import type {
  ActionRequest,
  ActionResult,
  ChangesResult,
  CheckResult,
  CommitDetails,
  CommitInfo,
  DiffTabRequest,
  FileChange,
  FileDiff,
  Head,
  JobStatus,
  LogFilter,
  LogPage,
  PatchResult,
  PushPlan,
  RefsResult,
  ReposResult,
  RewriteKind,
  StashEntry
} from '../shared/protocol.ts'

interface Disposable {
  dispose(): void
}

interface FrameOrca {
  plugin: {
    request(name: string, input?: unknown, options?: { timeoutMs?: number }): Promise<any>
    on(event: string, handler: (payload: any) => void): Disposable
  }
  on(event: string, handler: (payload: any) => void): Disposable
  host: { has(method: string): boolean; call(method: string, params?: unknown): Promise<any> }
  document?: { get(): Promise<{ content: { kind: string; text?: string } }> }
}

export const orca = (globalThis as unknown as { orca: FrameOrca }).orca

const LONG = { timeoutMs: 120_000 }

export const api = {
  resolve: (input: { prefer?: string; workspace?: { id: string; path: string } } = {}): Promise<ReposResult> =>
    orca.plugin.request('repos.resolve', input, LONG),
  refs: (root: string): Promise<RefsResult> => orca.plugin.request('repo.refs', { root }),
  watch: (root: string): Promise<{ ok: boolean }> => orca.plugin.request('repo.watch', { root }),
  page: (root: string, filter: LogFilter, skip: number, limit?: number): Promise<LogPage> =>
    orca.plugin.request('log.page', { root, filter, skip, ...(limit ? { limit } : {}) }, LONG),
  details: (root: string, hash: string): Promise<CommitDetails> => orca.plugin.request('commit.details', { root, hash }),
  diff: (root: string, hash: string, file: FileChange, wholeFile: boolean, working = false): Promise<FileDiff> =>
    orca.plugin.request(
      'file.diff',
      {
        root,
        hash,
        path: file.path,
        ...(file.oldPath ? { oldPath: file.oldPath } : {}),
        ...(file.base ? { base: file.base, tip: file.tip } : {}),
        ...(working ? { working } : {}),
        wholeFile
      },
      LONG
    ),
  selectionFiles: (root: string, hashes: string[]): Promise<{ files: FileChange[]; moreFiles?: number }> =>
    orca.plugin.request('selection.files', { root, hashes }, LONG),
  dirty: (root: string): Promise<{ files: string[] }> => orca.plugin.request('repo.dirty', { root }),
  pushCheck: (root: string, remote?: string, remoteBranch?: string): Promise<PushPlan> =>
    orca.plugin.request('push.check', { root, ...(remote ? { remote } : {}), ...(remoteBranch ? { remoteBranch } : {}) }, LONG),
  patch: (root: string, hashes: string[], path?: string, overwrite = false): Promise<PatchResult> =>
    orca.plugin.request('patch.create', { root, hashes, ...(path ? { path, overwrite } : {}) }, LONG),
  check: (root: string, kind: RewriteKind, hashes: string[]): Promise<CheckResult> =>
    orca.plugin.request('action.check', { root, kind, hashes }, LONG),
  /**
   * Runs an action to its end, however long it takes; a cancelled or failed job is a result with ok: false.
   * `expect` is the HEAD that was on screen when the user chose the action.
   */
  run: async (root: string, action: ActionRequest, expect?: Head | null, onStart?: (cancel: () => void) => void): Promise<ActionResult> => {
    const { jobId } = (await orca.plugin.request('action.start', { root, action, ...(expect ? { expect } : {}) })) as { jobId: string }
    onStart?.(() => void orca.plugin.request('job.cancel', { jobId }).catch(() => undefined))
    for (;;) {
      const job = (await orca.plugin.request('job.wait', { jobId, waitMs: 15_000 }, LONG)) as JobStatus
      if (job.state === 'running') continue
      return job.result ?? { ok: false, message: job.state === 'cancelled' ? 'Cancelled.' : (job.error ?? 'The action failed.') }
    }
  },
  changes: (root: string): Promise<ChangesResult> => orca.plugin.request('changes.list', { root }, LONG),
  commitInfo: (root: string): Promise<CommitInfo> => orca.plugin.request('commit.info', { root }),
  stashes: (root: string): Promise<{ stashes: StashEntry[] }> => orca.plugin.request('stash.list', { root }),
  stashFiles: (root: string, hash: string): Promise<{ files: FileChange[]; moreFiles?: number }> => orca.plugin.request('stash.files', { root, hash }),
  openFile: (root: string, path: string): Promise<{ ok: boolean; reason?: string }> => orca.plugin.request('file.open', { root, path }),
  openTab: (workspaceId?: string | null, history?: { root: string; path: string }): Promise<{ ok: boolean; reason?: string }> =>
    orca.plugin.request('tab.open', { ...(workspaceId ? { workspaceId } : {}), ...(history ? { history } : {}) }),
  openDiffTab: (request: DiffTabRequest): Promise<{ ok: boolean; reason?: string }> => orca.plugin.request('diff.openTab', request)
}

export function errorMessage(error: unknown): string {
  if (error && typeof error === 'object' && 'message' in error) return String((error as Error).message)
  return String(error)
}

/** Copies through a selection: frames refuse navigator.clipboard. Call it from a click or key press. */
export function copyText(text: string): boolean {
  const area = document.createElement('textarea')
  area.value = text
  area.setAttribute('readonly', '')
  area.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0'
  const focused = document.activeElement as HTMLElement | null
  document.body.append(area)
  area.select()
  let copied = false
  try {
    copied = document.execCommand('copy')
  } catch {
    copied = false
  }
  area.remove()
  focused?.focus({ preventScroll: true })
  return copied
}
