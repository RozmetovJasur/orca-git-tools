import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute } from 'node:path'
import type { PatchResult } from '../shared/protocol.ts'
import { diskPath, lstat } from './changes.ts'
import type { Git } from './git.ts'

/** Frame responses are capped at 1 MiB; bigger patches can only be saved. */
export const MAX_PATCH_TEXT = 900_000

const slug = (subject: string) =>
  subject
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'commit'

/** `git format-patch` output for `hashes`, oldest first, as one mbox. */
export async function formatPatch(git: Git, hashes: string[]): Promise<{ text: string; name: string }> {
  if (!Array.isArray(hashes) || !hashes.length) throw new Error('Select at least one commit.')
  if (!hashes.every((hash) => typeof hash === 'string' && /^[0-9a-f]{40}$/.test(hash))) throw new Error('Invalid commit.')
  const order = (await git.out(['rev-list', '--no-walk', '--topo-order', '--reverse', '--parents', ...new Set(hashes), '--']))
    .trim()
    .split('\n')
    .map((line) => line.split(' '))
  if (order.some((ids) => ids.length > 2)) throw new Error('Merge commits cannot be exported as a patch.')
  const parts: string[] = []
  for (const [hash] of order) parts.push(await git.out(['format-patch', '--stdout', '--binary', '--no-signature', '-1', hash, '--']))
  const subject = order.length === 1 ? (await git.out(['log', '-1', '--format=%s', order[0][0], '--'])).trim() : ''
  return { text: parts.join(''), name: order.length === 1 ? `${slug(subject)}.patch` : `${order.length}-commits.patch` }
}

/** Returns the patch text, or writes it to `path` (relative to `root`) when one is given. */
export async function createPatch(git: Git, root: string, hashes: string[], path?: string, overwrite = false): Promise<PatchResult> {
  const { text, name } = await formatPatch(git, hashes)
  if (!path) {
    return Buffer.byteLength(JSON.stringify(text)) > MAX_PATCH_TEXT ? { ok: true, name, size: text.length, tooLarge: true } : { ok: true, name, size: text.length, text }
  }
  if (typeof path !== 'string' || !path.trim()) return { ok: false, reason: 'Enter a file path.' }
  const file = path.trim().replace(/\\/g, '/').replace(/^(\.\/)+/, '')
  if (isAbsolute(file) || file.split('/').includes('..')) {
    return { ok: false, reason: 'Enter a path inside the repository, or copy the patch to the clipboard.' }
  }
  if (file.toLowerCase().split('/').includes('.git')) return { ok: false, reason: 'A patch cannot be saved in the git folder.' }
  const target = diskPath(root, file)
  const there = lstat(target)
  if (there && !there.isFile()) return { ok: false, reason: `${target} is not a plain file.` }
  if (there && !overwrite) return { ok: false, exists: true, reason: `${target} already exists.` }
  mkdirSync(dirname(target), { recursive: true })
  if (there) unlinkSync(target)
  writeFileSync(target, text, { flag: 'wx' })
  return { ok: true, name, size: text.length, path: target }
}
