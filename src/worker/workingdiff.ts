// The uncommitted changes of one file: HEAD against what is on disk.
import { existsSync } from 'node:fs'
import type { FileDiff } from '../shared/protocol.ts'
import { diskPath, lstat } from './changes.ts'
import { DIFF_OPTIONS, literal, parseUnifiedDiff } from './diff.ts'
import { GitError, lastLines, type Git } from './git.ts'
import { EMPTY_TREE, readHead } from './log.ts'

const MAX_FILE = 20 * 1024 * 1024

export async function readWorkingDiff(git: Git, root: string, path: string, oldPath?: string, wholeFile = false): Promise<FileDiff> {
  const target = diskPath(root, path)
  if (oldPath !== undefined) diskPath(root, oldPath)
  const stat = lstat(target)
  if (stat && stat.size > MAX_FILE) throw new Error('This file is too large to compare here.')
  const { hash } = await readHead(git)
  const base = hash ?? EMPTY_TREE
  const paths = [...(oldPath && oldPath !== path ? [literal(oldPath)] : []), literal(path)]
  const result = (text: string): FileDiff => ({ path, ...(oldPath ? { oldPath } : {}), ...parseUnifiedDiff(text) })
  const known = (await git.out(['ls-files', '-z', '--', literal(path)])) !== '' || (await git.out(['ls-tree', '--name-only', '-z', base, '--', path], {}).catch(() => '')) !== ''
  if (known || !stat) return result(await git.out(['diff', ...DIFF_OPTIONS(wholeFile), base, '--', ...paths]))
  // Unversioned: git compares it with nothing. This form of diff exits with 1 when there are differences.
  const added = await git.run(['diff', '--no-index', ...DIFF_OPTIONS(wholeFile), '--', process.platform === 'win32' ? 'NUL' : '/dev/null', `./${path}`])
  if (added.code !== 0 && added.code !== 1) throw new GitError(lastLines(added.stderr), added)
  if (!existsSync(target) && !lstat(target)) throw new Error(`${path} no longer exists.`)
  return result(added.stdout)
}
