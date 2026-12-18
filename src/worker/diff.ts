import type { DiffHunk, FileDiff } from '../shared/protocol.ts'
import type { Git } from './git.ts'
import { MAX_RESPONSE } from './log.ts'

/** Lines kept per file; beyond this the diff is marked truncated. */
export const MAX_DIFF_LINES = 20_000
const HUNK = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@ ?(.*)$/

/** Parses the unified diff of a single file. */
export function parseUnifiedDiff(stdout: string, maxLines = MAX_DIFF_LINES): Pick<FileDiff, 'binary' | 'truncated' | 'hunks'> {
  const hunks: DiffHunk[] = []
  let binary = false
  let truncated = false
  let count = 0
  let size = 0
  let hunk: DiffHunk | null = null
  let oldLine = 0
  let newLine = 0
  for (const raw of stdout.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
    if (!hunk) {
      if (/^Binary files .* differ$/.test(line) || line === 'GIT binary patch') binary = true
    }
    const header = HUNK.exec(line)
    if (header) {
      oldLine = Number(header[1])
      newLine = Number(header[2])
      hunk = { oldStart: oldLine, newStart: newLine, section: header[3].trim(), lines: [] }
      hunks.push(hunk)
      continue
    }
    if (!hunk) continue
    // The same file again: git shows a file that became a link, or a rewritten rename, as two changes.
    if (line.startsWith('diff --git ')) {
      hunk = null
      continue
    }
    const kind = line[0]
    if (kind !== ' ' && kind !== '+' && kind !== '-') continue
    // Orca passes at most 1 MiB to a page, with the line numbers and quotes around each line.
    size += Buffer.byteLength(JSON.stringify(line)) + 50
    if (++count > maxLines || size > MAX_RESPONSE) {
      truncated = true
      break
    }
    const text = line.slice(1)
    if (kind === ' ') hunk.lines.push({ kind, text, old: oldLine++, new: newLine++ })
    else if (kind === '-') hunk.lines.push({ kind, text, old: oldLine++ })
    else hunk.lines.push({ kind, text, new: newLine++ })
  }
  return { binary, truncated, hunks }
}

export const literal = (path: string) => `:(literal)${path}`

/** Plain text diffs of git's own, whatever tools the repository or the user set up for them. */
export const DIFF_OPTIONS = (wholeFile: boolean) => ['--no-ext-diff', '--no-textconv', '-M', '-p', '--submodule=short', '--ignore-submodules=dirty', '--src-prefix=a/', '--dst-prefix=b/', `-U${wholeFile ? 1_000_000 : 3}`]

const HASH = /^[0-9a-f]{40}$/

/**
 * The changes `hash` made to `path` (renamed from `oldPath`), against its first parent;
 * or, given `range`, the changes from `range.base` to `range.tip` (a multi-commit selection).
 */
export async function readFileDiff(
  git: Git,
  hash: string,
  path: string,
  oldPath?: string,
  wholeFile = false,
  range?: { base: string; tip: string }
): Promise<FileDiff> {
  if (!HASH.test(hash)) throw new Error(`Invalid commit: ${hash}`)
  if (!path || typeof path !== 'string') throw new Error('Missing file path.')
  if (range && !(HASH.test(range.base) && HASH.test(range.tip))) throw new Error('Invalid commit range.')
  const parents = range ? [range.base] : (await git.out(['rev-list', '--parents', '-n1', hash, '--'])).trim().split(' ').slice(1)
  const to = range ? range.tip : hash
  const paths = [...(oldPath && oldPath !== path ? [literal(oldPath)] : []), literal(path)]
  const options = DIFF_OPTIONS(wholeFile)
  const args = parents.length
    ? ['diff', ...options, parents[0], to, '--', ...paths]
    : ['diff-tree', '--root', '--no-commit-id', ...options, hash, '--', ...paths]
  return { path, ...(oldPath ? { oldPath } : {}), ...parseUnifiedDiff(await git.out(args)) }
}
