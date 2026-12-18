import { watch, type FSWatcher } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import type { Git } from './git.ts'

// Only these paths (relative to a git dir) change what the log shows.
const RELEVANT = /^(HEAD|ORIG_HEAD|FETCH_HEAD|MERGE_HEAD|CHERRY_PICK_HEAD|REVERT_HEAD|packed-refs|refs|rebase-merge|rebase-apply|worktrees)(\/|$)/

export function isRelevant(file: string | null): boolean {
  if (!file) return true
  const path = file.split(sep).join('/')
  return !path.endsWith('.lock') && RELEVANT.test(path)
}

export interface RepoWatcher {
  close(): void
}

/** Calls `onChange` (debounced) when refs, HEAD or a sequencer state of the repository change. */
export async function watchRepo(git: Git, root: string, onChange: () => void, delayMs = 400): Promise<RepoWatcher> {
  const [gitDir, commonDir] = (await git.out(['rev-parse', '--git-dir', '--git-common-dir']))
    .split(/\r?\n/)
    .filter(Boolean)
    .map((dir) => resolve(root, dir))
  let timer: ReturnType<typeof setTimeout> | undefined
  const fire = () => {
    clearTimeout(timer)
    timer = setTimeout(onChange, delayMs)
  }
  const watchers: FSWatcher[] = []
  // Not the whole git folder: its objects alone are hundreds of folders to watch.
  const targets: { dir: string; recursive: boolean }[] = [
    ...[...new Set([gitDir, commonDir])].map((dir) => ({ dir, recursive: false })),
    { dir: join(commonDir, 'refs'), recursive: true }
  ]
  for (const { dir, recursive } of targets) {
    try {
      const watcher = watch(dir, { recursive }, (_event, file) => {
        const name = file ? file.toString() : null
        if (recursive ? !name?.endsWith('.lock') : isRelevant(name)) fire()
      })
      watcher.on('error', () => watcher.close())
      watchers.push(watcher)
    } catch {
      // Watching is unavailable here: the pages still refresh on focus.
    }
  }
  return {
    close() {
      clearTimeout(timer)
      watchers.forEach((w) => w.close())
    }
  }
}
