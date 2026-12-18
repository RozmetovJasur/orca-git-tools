import { spawn } from 'node:child_process'

export interface GitResult {
  ok: boolean
  code: number | null
  stdout: string
  stderr: string
}

export interface GitOptions {
  env?: Record<string, string>
  timeoutMs?: number
  /** Written to git's standard input. */
  input?: string
  /** Stops git (and the hooks it runs). Only for steps that leave nothing half done. */
  signal?: AbortSignal
  /** Called with the process id of git, which is also the id of its process group, as soon as it runs. */
  onStart?: (pid: number) => void
}

export interface Git {
  run(args: string[], options?: GitOptions): Promise<GitResult>
  /** Runs and returns stdout, throwing a readable Error when git fails. */
  out(args: string[], options?: GitOptions): Promise<string>
}

export class GitError extends Error {
  readonly result: GitResult
  constructor(message: string, result: GitResult) {
    super(message)
    this.result = result
  }
}

/** For steps that change files or run hooks; jobs wait for them, so nothing else limits them. */
export const LONG_MS = 10 * 60_000
const MAX_OUTPUT = 64 * 1024 * 1024
/** A hook may leave a background process holding git's output open: don't wait for that one. */
const AFTER_EXIT_MS = 500

export function lastLines(text: string, count = 6): string {
  return text.trim().split(/\r?\n/).slice(-count).join('\n')
}

/** `\\wsl.localhost\<distro>\...` or `\\wsl$\<distro>\...`, a WSL file system seen from Windows. */
export const isWslPath = (path: string) => /^[\\/]{2}wsl(\.localhost|\$)[\\/]/i.test(path)

/** The worker's environment without what would point git at another repository or index. */
function baseEnv(): Record<string, string | undefined> {
  const env = { ...process.env }
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_NAMESPACE', 'GIT_PREFIX']) delete env[name]
  return env
}

/** Commands that change files or refs, or use the network: stopping them early could leave a half-written tree. */
const SLOW = new Set(['branch', 'checkout', 'checkout-index', 'cherry-pick', 'commit', 'config', 'fetch', 'merge', 'push', 'read-tree', 'rebase', 'reset', 'revert', 'stash', 'tag', 'update-index', 'update-ref'])

function defaultLimit(args: string[]): number {
  let i = 0
  while (args[i]?.startsWith('-')) i += args[i] === '-c' ? 2 : 1
  return SLOW.has(args[i]) ? LONG_MS : 60_000
}

/** How long a stopped git and its hooks may take to clean up, and then to end. */
const INTERRUPT_MS = 10_000
const KILL_MS = 5000

const running = new Set<{ interrupt(): void }>()

/** For the worker's own end: stops the commands that may be cancelled. */
export function interruptAll(): void {
  for (const entry of running) entry.interrupt()
}

export function createGit(root: string, gitPath = 'git'): Git {
  // Git for Windows sees WSL files as owned by someone else and refuses them ("dubious ownership").
  // Set through the environment so git processes started by git itself (rebase exec) inherit it.
  const trust = isWslPath(root) ? { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'safe.directory', GIT_CONFIG_VALUE_0: '*' } : {}
  const run = (args: string[], options: GitOptions = {}) =>
    new Promise<GitResult>((resolve) => {
      const stopped = (reason: string): GitResult => ({ ok: false, code: null, stdout: '', stderr: reason })
      if (options.signal?.aborted) return resolve(stopped('Cancelled.'))
      const posix = process.platform !== 'win32'
      // core.fsmonitor off: it can name a program, and merely looking at a repository must not start one.
      const child = spawn(gitPath, ['-c', 'core.quotepath=off', '-c', 'color.ui=false', '-c', 'log.showSignature=false', '-c', 'core.fsmonitor=false', ...args], {
        cwd: root,
        // Optional locks off: reading the state must never make a git command run elsewhere fail.
        env: { ...baseEnv(), GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_EDITOR: ':', LC_ALL: 'C', ...trust, ...options.env },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        // Its own process group, so that stopping git also stops the hooks it started.
        detached: posix
      })
      const out: Buffer[] = []
      const err: Buffer[] = []
      let size = 0
      let reason = ''
      let settled = false
      let force: ReturnType<typeof setTimeout> | undefined
      let afterExit: ReturnType<typeof setTimeout> | undefined
      const kill = (signal: NodeJS.Signals) => {
        try {
          if (posix && child.pid) process.kill(-child.pid, signal)
          else child.kill(signal)
        } catch {
          // Already gone.
        }
      }
      const alive = () => {
        if (!posix || !child.pid) return false
        try {
          process.kill(-child.pid, 0)
          return true
        } catch {
          return false
        }
      }
      // As Ctrl+C in a terminal does: hooks that put the user's files aside get the time to bring them back.
      const stop = (why: string) => {
        if (reason || settled) return
        reason = why
        kill('SIGINT')
        force = setTimeout(() => {
          kill('SIGTERM')
          force = setTimeout(() => kill('SIGKILL'), KILL_MS)
        }, INTERRUPT_MS)
      }
      const onAbort = () => stop('Cancelled.')
      const limit = options.timeoutMs ?? defaultLimit(args)
      const timer = setTimeout(() => stop(`git ${args[0]} took longer than ${Math.round(limit / 1000)} seconds and was stopped.`), limit)
      const entry = { interrupt: () => void (reason || kill('SIGINT')) }
      // Once only: a second interrupt would stop a hook that is just putting files back. And only what may be
      // cancelled: a checkout or merge goes on to its end without the worker, rather than stop half way.
      if (options.signal) running.add(entry)
      const finish = (code: number | null, problem = '') => {
        if (settled) return
        // Stopped means all of it: a hook may still be putting files back when git itself has ended.
        if (reason && alive()) {
          afterExit = setTimeout(() => finish(code, problem), 50)
          return
        }
        settled = true
        running.delete(entry)
        clearTimeout(timer)
        clearTimeout(force)
        clearTimeout(afterExit)
        options.signal?.removeEventListener('abort', onAbort)
        child.stdout.destroy()
        child.stderr.destroy()
        const stderr = Buffer.concat(err).toString('utf8')
        const why = reason || problem
        resolve({ ok: code === 0 && !why, code, stdout: Buffer.concat(out).toString('utf8'), stderr: why ? `${stderr}${stderr && !stderr.endsWith('\n') ? '\n' : ''}${why}` : stderr })
      }
      const collect = (into: Buffer[]) => (chunk: Buffer) => {
        size += chunk.length
        if (size > MAX_OUTPUT) return stop('git printed more than can be shown.')
        into.push(chunk)
      }
      child.stdout.on('data', collect(out))
      child.stderr.on('data', collect(err))
      child.on('error', (error) => finish(null, error.message))
      child.on('exit', (code) => (afterExit = setTimeout(() => finish(code), AFTER_EXIT_MS)))
      child.on('close', (code) => {
        clearTimeout(afterExit)
        finish(code)
      })
      try {
        if (child.pid && posix) options.onStart?.(child.pid)
      } catch (error) {
        // Without its lock git must not go on: it would work beside another command.
        stop(`The lock of the repository is gone (${error instanceof Error ? error.message : String(error)}).`)
      }
      // git may end without reading its input.
      child.stdin.on('error', () => undefined)
      child.stdin.end(options.input ?? '')
      options.signal?.addEventListener('abort', onAbort, { once: true })
    })
  return {
    run,
    async out(args, options) {
      const result = await run(args, options)
      if (!result.ok) throw new GitError(lastLines(result.stderr || result.stdout) || `git ${args[0]} failed`, result)
      return result.stdout
    }
  }
}

/** Paths as git's `-z` / `--pathspec-file-nul` input. */
export const nul = (paths: string[]) => paths.map((path) => `${path}\0`).join('')
