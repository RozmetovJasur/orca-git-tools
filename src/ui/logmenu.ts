// The commit context menu and the history actions behind it. Every action runs in the repository of the selection.
import { api, copyText, errorMessage } from './api.ts'
import { showBanner } from './banner.ts'
import { askDirtyCheckout, askName, askPatch, askRebasePlan, askReset, busy, confirm, editMessage, pushedWarning } from './dialogs.ts'
import { refLabels, shortHash } from './format.ts'
import { act, noteHeads, runJobs } from './logact.ts'
import { copyHashes, selectionByRoot } from './logrows.ts'
import { S, isFiltered, repoOf } from './logstate.ts'
import { showMenu, type MenuEntry } from './menu.ts'
import { headOf, operationOf } from './repos.ts'
import type { RewriteKind } from '../shared/protocol.ts'

export const ONE_REPO = 'Select commits of one repository'

/** Why the selection can't be rewritten by a rebase from HEAD (mirrors the worker's checks), if it can't. */
function rewriteBlocker(root: string, hashes: string[], fixupParent: boolean): string | undefined {
  if (isFiltered()) return undefined
  const per = S.perRepo.get(root)
  if (!per) return undefined
  const position = new Map(per.mainline.map((row, i) => [row.hash, i]))
  let oldest = -1
  for (const hash of hashes) {
    const i = position.get(hash)
    if (i === undefined) {
      return per.reachable.has(hash)
        ? 'Commits of merged branches cannot be rewritten (not on the first-parent history of HEAD)'
        : 'Only commits of the current branch can be rewritten'
    }
    oldest = Math.max(oldest, i)
  }
  if (fixupParent) oldest++
  const merge = per.mainline.slice(0, oldest + 1).find((row) => row.parents.length > 1)
  if (merge) return `History between HEAD and the selection contains the merge commit ${shortHash(merge.hash)}`
  return undefined
}

async function checked(root: string, kind: RewriteKind, hashes: string[]) {
  const done = busy('Checking…')
  try {
    const check = await api.check(root, kind, hashes)
    if (!check.ok) {
      showBanner(check.reason, 'error')
      return null
    }
    return check
  } catch (error) {
    showBanner(errorMessage(error), 'error')
    return null
  } finally {
    done()
  }
}

const confirmPushed = (pushed: string[], what: string) =>
  pushed.length ? confirm('Commits Already Pushed', pushedWarning(pushed), what, true) : Promise.resolve(true)

async function squash(root: string, hashes: string[]): Promise<void> {
  const check = await checked(root, 'squash', hashes)
  if (!check) return
  const chosen = new Set(hashes)
  const combined = check.commits.filter((c) => chosen.has(c.hash)).map((c) => c.message).join('\n\n')
  const message = await editMessage('Squash Commits', combined, 'Squash', check.pushed.length ? pushedWarning(check.pushed) : null)
  if (message) await act(root, { kind: 'squash', hashes, message }, `Squashing ${hashes.length} commits…`)
}

async function fixup(root: string, hashes: string[]): Promise<void> {
  const check = await checked(root, 'fixup', hashes)
  if (check && (await confirmPushed(check.pushed, 'Fixup'))) await act(root, { kind: 'fixup', hashes }, 'Fixing up…')
}

async function drop(root: string, hashes: string[]): Promise<void> {
  const check = await checked(root, 'drop', hashes)
  if (check && (await confirmPushed(check.pushed, 'Drop'))) await act(root, { kind: 'drop', hashes }, `Dropping ${hashes.length} commit${hashes.length > 1 ? 's' : ''}…`)
}

async function reword(root: string, hash: string): Promise<void> {
  const check = await checked(root, 'reword', [hash])
  if (!check) return
  const current = check.commits.find((c) => c.hash === hash)?.message ?? ''
  const message = await editMessage('Edit Commit Message', current, 'OK', check.pushed.length ? pushedWarning(check.pushed) : null)
  if (message && message !== current) await act(root, { kind: 'reword', hash, message }, 'Updating message…')
}

async function rebaseFrom(root: string, hash: string): Promise<void> {
  const check = await checked(root, 'rebase', [hash])
  if (!check) return
  const plan = await askRebasePlan(check.commits, check.pushed)
  if (plan) await act(root, { kind: 'rebase', plan }, 'Rebasing…')
}

async function undoCommit(root: string, hash: string): Promise<void> {
  const check = await checked(root, 'undo', [hash])
  if (check && (await confirmPushed(check.pushed, 'Undo Commit'))) await act(root, { kind: 'undo', hash }, 'Undoing commit…')
}

async function newBranch(root: string, hash: string): Promise<void> {
  const answer = await askName('Create New Branch', 'Branch name', 'Create', { label: 'Checkout branch', checked: true })
  if (answer) await act(root, { kind: 'branch', hash, name: answer.name, checkout: answer.checked }, 'Creating branch…')
}

async function newTag(root: string, hash: string): Promise<void> {
  const answer = await askName(`Create Tag on ${shortHash(hash)}`, 'Tag name', 'Create')
  if (answer) await act(root, { kind: 'tag', hash, name: answer.name }, 'Creating tag…')
}

async function reset(root: string, hash: string): Promise<void> {
  const mode = await askReset(headOf(repoOf(root)!).branch, hash)
  if (!mode) return
  if (mode === 'hard' && !(await confirm('Hard Reset', 'Uncommitted changes will be lost. Continue?', 'Reset', true))) return
  await act(root, { kind: 'reset', hash, mode }, 'Resetting…')
}

async function checkout(root: string, target: string): Promise<void> {
  const label = /^[0-9a-f]{40}$/.test(target) ? shortHash(target) : target
  let stash = false
  try {
    const { files } = await api.dirty(root)
    if (files.length) {
      const choice = await askDirtyCheckout(label, files)
      if (!choice) return
      stash = choice === 'stash'
    }
  } catch {
    // Let git decide: it refuses a checkout that would lose changes.
  }
  await runJobs([{ root, action: { kind: 'checkout', target, ...(stash ? { stash } : {}) } }], `Checking out ${label}…`)
}

async function createPatch(root: string, hashes: string[]): Promise<void> {
  const done = busy('Creating patch…')
  let preview
  try {
    preview = await api.patch(root, hashes)
  } catch (error) {
    preview = { ok: false as const, reason: errorMessage(error) }
  } finally {
    done()
  }
  if (!preview.ok) return showBanner(preview.reason, 'error')
  const choice = await askPatch(hashes.length, preview.size, preview.name, Boolean(preview.text))
  if (!choice) return
  if (choice.action === 'copy') {
    if (copyText(preview.text!)) showBanner(`Copied the patch of ${hashes.length === 1 ? shortHash(hashes[0]) : `${hashes.length} commits`}.`, 'success')
    else showBanner('Could not copy to the clipboard.', 'error')
    return
  }
  try {
    let saved = await api.patch(root, hashes, choice.path)
    if (!saved.ok && saved.exists) {
      if (!(await confirm('File Already Exists', `${saved.reason} Overwrite it?`, 'Overwrite', true))) return
      saved = await api.patch(root, hashes, choice.path, true)
    }
    if (!saved.ok) return showBanner(saved.reason, 'error')
    const path = saved.path!
    showBanner(`Patch saved to ${path}.`, 'success', [{ label: 'Copy Path', run: () => void copyText(path) }])
  } catch (error) {
    showBanner(errorMessage(error), 'error')
  }
}

export function commitMenu(x: number, y: number, restoreFocus?: HTMLElement): void {
  noteHeads()
  const groups = selectionByRoot()
  if (!groups.size) return
  const roots = [...groups.keys()]
  const oneRepo = roots.length === 1
  const root = roots[0]
  const repo = repoOf(root)
  if (!repo) return
  const commits = groups.get(root)!
  const all = [...groups.values()].flat()
  const hashes = commits.map((c) => c.hash)
  const n = all.length
  const single = n === 1 ? commits[0] : null
  const merges = all.some((c) => c.parents.length > 1)
  const operation = operationOf(repo)
  const per = S.perRepo.get(root)
  const head = headOf(repo)
  const rewriteHint = !oneRepo ? ONE_REPO : operation ? `A ${operation} is in progress` : rewriteBlocker(root, hashes, false)
  const rewriteOff = Boolean(rewriteHint)
  const fixupHint = !oneRepo ? ONE_REPO : operation ? rewriteHint : rewriteBlocker(root, hashes, n === 1)
  const plural = n > 1 ? 's' : ''
  const need = (hint: string) => (oneRepo ? hint : ONE_REPO)

  const entries: MenuEntry[] = [
    { label: `Copy Revision Number${plural}`, icon: 'copy', shortcut: 'Ctrl+C', run: copyHashes },
    {
      label: 'Cherry-Pick',
      icon: 'cherry',
      disabled: !oneRepo || Boolean(operation) || (!isFiltered() && hashes.some((hash) => per?.reachable.has(hash))) || merges,
      hint: !oneRepo ? ONE_REPO : operation ? `A ${operation} is in progress` : merges ? 'Merge commits cannot be cherry-picked here' : 'Already in the current branch',
      run: () => void act(root, { kind: 'cherryPick', hashes }, 'Cherry-picking…')
    },
    {
      label: 'Create Patch…',
      icon: 'patch',
      disabled: !oneRepo || merges,
      hint: need('Merge commits cannot be exported as a patch'),
      run: () => void createPatch(root, hashes)
    },
    'separator',
    { label: 'Checkout Revision', icon: 'checkout', disabled: !single, hint: need('Select one commit'), run: () => void checkout(root, single!.hash) }
  ]
  if (single) {
    for (const label of refLabels(single.refs, head.branch)) {
      if (label.kind === 'local' && !label.current) {
        const name = label.refs[0]
        entries.push({ label: `Checkout '${name}'`, run: () => void checkout(root, name) })
      } else if (label.kind === 'remote') {
        const name = label.text.slice(label.text.indexOf('/') + 1)
        if (!repo.refs?.locals.some((l) => l.name === name)) {
          entries.push({ label: `Checkout '${label.text}' as '${name}'`, run: () => void checkout(root, name) })
        }
      }
    }
  }
  entries.push(
    'separator',
    {
      label: 'Reset Current Branch to Here…',
      icon: 'reset',
      disabled: !single || Boolean(operation),
      hint: !oneRepo ? ONE_REPO : operation ? `A ${operation} is in progress` : 'Select one commit',
      run: () => void reset(root, single!.hash)
    },
    {
      label: `Revert Commit${plural}`,
      icon: 'revert',
      disabled: !oneRepo || Boolean(operation) || merges,
      hint: !oneRepo ? ONE_REPO : operation ? `A ${operation} is in progress` : 'Merge commits cannot be reverted here',
      run: () => void act(root, { kind: 'revert', hashes }, 'Reverting…')
    },
    {
      label: 'Undo Commit…',
      icon: 'undo',
      disabled: !single || single.hash !== head.hash || Boolean(operation),
      hint: need('Only the latest commit can be undone'),
      run: () => void undoCommit(root, single!.hash)
    },
    'separator',
    { label: 'Edit Commit Message…', icon: 'edit', disabled: !single || rewriteOff, hint: rewriteHint ?? 'Select one commit', run: () => void reword(root, single!.hash) },
    { label: n > 1 ? 'Fixup Commits' : 'Fixup into Previous', icon: 'fixup', disabled: Boolean(fixupHint), hint: fixupHint, run: () => void fixup(root, hashes) },
    { label: 'Squash Commits…', icon: 'squash', disabled: n < 2 || rewriteOff, hint: rewriteHint ?? 'Select at least two commits', run: () => void squash(root, hashes) },
    { label: `Drop Commit${plural}`, icon: 'drop', disabled: rewriteOff, hint: rewriteHint, run: () => void drop(root, hashes) },
    {
      label: 'Interactively Rebase from Here…',
      icon: 'rebase',
      disabled: !single || rewriteOff,
      hint: rewriteHint ?? 'Select one commit',
      run: () => void rebaseFrom(root, single!.hash)
    },
    'separator',
    { label: 'New Branch…', icon: 'branch', disabled: !single, hint: need('Select one commit'), run: () => void newBranch(root, single!.hash) },
    { label: 'New Tag…', icon: 'tag', disabled: !single, hint: need('Select one commit'), run: () => void newTag(root, single!.hash) }
  )
  showMenu(x, y, entries, restoreFocus)
}
