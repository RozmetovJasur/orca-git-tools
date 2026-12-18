// Orca opens a custom editor on a file, so every tab has a small file of its own in DIR.
import { randomBytes } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { DiffTabRequest, FileChange, LogTabDocument } from '../shared/protocol.ts'
import { pathInside } from './repo.ts'

/** Folder, inside the workspace, holding the small files that tabs open. */
export const DIR = '.orca-git-tools'
const KEEP = 40

const baseName = (path: string) => path.slice(path.lastIndexOf('/') + 1)
const safe = (text: string) => text.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/, '').slice(0, 80) || 'file'

/** `name.ts @1a2b3c4d.gtdiff`; the parent folder is added when another changed file has the same name. */
export function diffAnchorName(files: FileChange[], index: number, hash: string, workingIn?: string): string {
  const path = files[index].path
  const name = baseName(path)
  const parts = path.split('/')
  const twin = files.some((f, i) => i !== index && baseName(f.path) === name) && parts.length > 1
  const where = twin ? ` (${safe(parts[parts.length - 2])})` : ''
  return `${safe(name)}${where} ${workingIn === undefined ? `@${hash.slice(0, 8)}` : `- ${safe(workingIn)}, uncommitted`}.gtdiff`
}

export function validDiffRequest(input: unknown): DiffTabRequest {
  const req = (input ?? {}) as DiffTabRequest
  const isText = (value: unknown) => typeof value === 'string' && value.length > 0 && value.length < 4096
  if (!isText(req.root) || !/^[0-9a-f]{4,64}$/i.test(String(req.hash))) throw new Error('Invalid diff request.')
  if (!Array.isArray(req.files) || !req.files.length || req.files.length > 20_000) throw new Error('Invalid diff request.')
  const files = req.files.map((f) => {
    if (!isText(f?.path) || !isText(f?.status) || (f.oldPath !== undefined && !isText(f.oldPath))) throw new Error('Invalid diff request.')
    const commit = (value: unknown) => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value)
    if ((f.base !== undefined || f.tip !== undefined) && !(commit(f.base) && commit(f.tip))) throw new Error('Invalid diff request.')
    return { status: f.status, path: f.path, ...(f.oldPath ? { oldPath: f.oldPath } : {}), ...(f.base ? { base: f.base, tip: f.tip } : {}) }
  })
  const index = Math.floor(Number(req.index))
  if (!(index >= 0 && index < files.length)) throw new Error('Invalid diff request.')
  return { root: req.root, hash: req.hash, files, index, ...(isText(req.workspaceId) ? { workspaceId: req.workspaceId } : {}), ...(req.working ? { working: true } : {}) }
}

/** Writes a tab's file and returns its path from the workspace folder. */
function writeAnchor(workspacePath: string, name: string, content: unknown): string {
  const dir = join(workspacePath, DIR)
  mkdirSync(dir, { recursive: true })
  // A project could bring a link of this name along: nothing is written through it.
  if (!lstatSync(dir).isDirectory()) throw new Error(`${dir} is not a folder.`)
  const next = join(dir, `.${randomBytes(6).toString('hex')}`)
  writeFileSync(next, `${JSON.stringify(content)}\n`, { flag: 'wx' })
  try {
    renameSync(next, join(dir, name))
  } catch (error) {
    rmSync(next, { force: true })
    throw error
  }
  return `${DIR}/${name}`
}

/** Writes the file a diff tab opens, removing the oldest ones beyond a few dozen. */
export function writeDiffAnchor(workspacePath: string, req: DiffTabRequest): string {
  const name = diffAnchorName(req.files, req.index, req.hash, req.working ? basename(req.root) : undefined)
  const { workspaceId: _, ...content } = req
  const path = writeAnchor(workspacePath, name, content)
  const dir = join(workspacePath, DIR)
  const old = readdirSync(dir)
    .filter((file) => file.endsWith('.gtdiff') && file !== name && existsSync(join(dir, file)))
    .map((file) => ({ file, time: statSync(join(dir, file)).mtimeMs }))
    .sort((a, b) => b.time - a.time)
    .slice(KEEP - 1)
  for (const { file } of old) {
    try {
      unlinkSync(join(dir, file))
    } catch {
      // Still open somewhere, or already gone: harmless.
    }
  }
  return path
}

export function writeLogAnchor(document: LogTabDocument): string {
  const name = document.history ? `History of ${safe(baseName(document.history.path))} (${safe(basename(document.history.root))}).gtlog` : 'Git Log.gtlog'
  if (document.history && !pathInside(document.path, document.history.root) && !pathInside(document.history.root, document.path)) throw new Error('This file is not in the workspace.')
  return writeAnchor(document.path, name, document)
}
