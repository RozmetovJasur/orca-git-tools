// The branches pane: the merged tree, what a click filters, and the branch menu with its per-repository actions.
import { api, copyText } from './api.ts'
import { renderBranches, type TreeRef } from './branches.ts'
import { askDirtyCheckout, askName, askRepos, confirm, type RepoChoice } from './dialogs.ts'
import { h, icon } from './dom.ts'
import { shortHash } from './format.ts'
import { act, type Job, noteHeads, runJobs } from './logact.ts'
import { applyFilter } from './logload.ts'
import { jumpTo } from './logrows.ts'
import { S, mergedRefs, prefs, repoOf, savePrefs } from './logstate.ts'
import { showMenu, type MenuEntry } from './menu.ts'
import { headOf, operationOf, repoColorVar } from './repos.ts'

const collapsed = new Set(prefs.collapsed)

export const treeSearch = h('input', { class: 'field tree-search', placeholder: 'Search branches', spellcheck: false }) as HTMLInputElement
export const tree = h('div', { class: 'tree', role: 'tree' })
const treeShowing = h('div', { class: 'tree-showing' })
export const branchesPane = h('aside', { class: 'pane branches' }, treeSearch, treeShowing, tree)

export function renderTree(): void {
  const shown = S.filter.branches ?? []
  treeShowing.replaceChildren(
    ...(shown.length
      ? [
          icon('filter'),
          h(
            'span',
            { class: 'label', title: shown.join('\n') },
            'Showing ',
            h('strong', null, shown.map((full) => full.replace(/^refs\/(heads|remotes|tags)\//, '')).join(', '))
          ),
          h('button', { class: 'link', onclick: () => applyFilter({ branches: [] }) }, 'Show all')
        ]
      : [h('span', { class: 'label' }, 'All branches'), h('span', { class: 'hint' }, 'Click a branch to show only it')])
  )
  treeShowing.classList.toggle('on', shown.length > 0)
  renderBranches(
    tree,
    {
      refs: S.repos.some((r) => r.refs) ? mergedRefs() : null,
      filtered: shown,
      collapsed,
      currentIn: (name) => S.repos.filter((r) => headOf(r).branch === name).map((r) => r.info.root),
      headHash: (root) => (repoOf(root) ? headOf(repoOf(root)!).hash : null),
      repoLabel: (root) => repoOf(root)?.label ?? root,
      onCollapse: () => {
        prefs.collapsed = [...collapsed]
        savePrefs()
        renderTree()
      },
      select: (root, hash) => void jumpTo(root, hash),
      toggleFilter: (full, additive) => {
        const next = additive
          ? shown.includes(full)
            ? shown.filter((b) => b !== full)
            : [...shown, full]
          : shown.length === 1 && shown[0] === full
            ? []
            : [full]
        applyFilter({ branches: next })
      },
      menu: (event, ref) => branchMenu(event, ref)
    },
    treeSearch.value
  )
}
treeSearch.addEventListener('input', renderTree)

const choices = (roots: string[]): RepoChoice[] =>
  roots.flatMap((root) => {
    const repo = repoOf(root)
    return repo ? [{ root, label: repo.label, color: repoColorVar(repo.color) }] : []
  })

/** Which repositories an action is for: asked only when several qualify. */
const pickRepos = (title: string, text: string, roots: string[], ok: string, options: { all?: boolean; danger?: boolean } = {}) =>
  askRepos({ title, text, repos: choices(roots), all: options.all ?? false, ok, danger: options.danger })

function branchMenu(event: MouseEvent, ref: TreeRef): void {
  noteHeads()
  const localName = ref.kind === 'remote' ? ref.name.slice(ref.name.indexOf('/') + 1) : ref.name
  const isBranch = ref.kind === 'local' || ref.kind === 'remote'
  const state = (root: string) => repoOf(root)!
  const branchOf = (root: string) => headOf(state(root)).branch
  const current = (root: string) => ref.kind === 'local' && branchOf(root) === ref.name
  const roots = ref.roots.filter((r) => repoOf(r))
  const several = S.repos.length > 1

  const checkoutRoots = (): string[] =>
    ref.kind === 'local'
      ? roots.filter((r) => !current(r))
      : ref.kind === 'remote'
        ? roots.filter((r) => !state(r).refs?.locals.some((l) => l.name === localName))
        : ref.kind === 'head'
          ? []
          : roots
  const intoRoots = roots.filter((r) => branchOf(r) && !current(r) && !operationOf(state(r)))
  const deleteRoots = roots.filter((r) => !current(r))
  const checkoutLabel = ref.kind === 'local' ? 'Checkout' : ref.kind === 'remote' ? `Checkout as '${localName}'` : 'Checkout Revision'
  const checkoutOff = checkoutRoots().length === 0

  const entries: MenuEntry[] = [
    {
      label: checkoutLabel,
      icon: 'checkout',
      disabled: checkoutOff,
      hint: ref.kind === 'remote' ? `A local branch ${localName} already exists` : ref.kind === 'head' ? 'HEAD is already checked out' : 'Already checked out',
      run: () => void checkoutFlow(ref, localName, checkoutRoots())
    },
    { label: `New Branch from '${ref.name}'…`, icon: 'branch', run: () => void newBranchFlow(ref) }
  ]
  if (isBranch) {
    entries.push(
      'separator',
      {
        label: several ? `Merge '${ref.name}' into the current branch` : `Merge '${ref.name}' into '${branchOf(roots[0]) ?? 'HEAD'}'`,
        icon: 'merge',
        disabled: !intoRoots.length,
        hint: intoHint(roots, current),
        run: () => void intoFlow('merge', ref, intoRoots)
      },
      {
        label: several ? `Rebase the current branch onto '${ref.name}'` : `Rebase '${branchOf(roots[0]) ?? 'HEAD'}' onto '${ref.name}'`,
        icon: 'rebase',
        disabled: !intoRoots.length,
        hint: intoHint(roots, current),
        run: () => void intoFlow('rebase', ref, intoRoots)
      }
    )
  }
  if (ref.kind === 'local') {
    entries.push(
      'separator',
      { label: 'Rename…', icon: 'edit', run: () => void renameFlow(ref) },
      { label: 'Delete', icon: 'trash', disabled: !deleteRoots.length, hint: 'The current branch cannot be deleted', run: () => void deleteFlow(ref, deleteRoots) }
    )
  }
  const on = S.filter.branches?.includes(ref.full)
  entries.push(
    'separator',
    { icon: 'search', label: on ? 'Show All Branches' : `Show Only '${ref.name}'`, run: () => applyFilter({ branches: on ? [] : [ref.full] }) },
    { label: 'Copy Name', icon: 'copy', run: () => copyText(ref.name) }
  )
  showMenu(event.clientX, event.clientY, entries)
}

function intoHint(roots: string[], current: (root: string) => boolean): string {
  if (roots.every(current)) return 'It is the current branch'
  if (roots.some((r) => operationOf(repoOf(r)!))) return 'An operation is in progress'
  return 'HEAD is detached'
}

/** Checks out in the chosen repositories, asking once what to do with uncommitted changes. */
async function checkoutFlow(ref: TreeRef, name: string, candidates: string[]): Promise<void> {
  const chosen = await pickRepos('Checkout', `Which repository should check out ${name}?`, candidates, 'Checkout', { all: true })
  if (!chosen) return
  const items = chosen.map((root) => ({ root, target: ref.kind === 'tag' ? ref.hashes[root] : name }))
  const label = ref.kind === 'tag' ? ref.name : /^[0-9a-f]{40}$/.test(name) ? shortHash(name) : name
  const dirty: { root: string; files: string[] }[] = []
  await Promise.all(
    items.map(async ({ root }) => {
      try {
        const { files } = await api.dirty(root)
        if (files.length) dirty.push({ root, files })
      } catch {
        // Let git decide: it refuses a checkout that would lose changes.
      }
    })
  )
  let stash = false
  if (dirty.length) {
    const files = dirty.flatMap((d) => d.files.map((f) => (S.repos.length > 1 ? `${repoOf(d.root)?.label}: ${f}` : f)))
    const choice = await askDirtyCheckout(label, files)
    if (!choice) return
    stash = choice === 'stash'
  }
  const stashed = new Set(dirty.map((d) => d.root))
  const jobs: Job[] = items.map(({ root, target }) => ({ root, action: { kind: 'checkout', target, ...(stash && stashed.has(root) ? { stash } : {}) } }))
  await runJobs(jobs, `Checking out ${label}…`)
}

async function newBranchFlow(ref: TreeRef): Promise<void> {
  const chosen = await pickRepos('New Branch', `In which repository should the branch start at '${ref.name}'?`, ref.roots, 'Continue', { all: true })
  if (!chosen) return
  const answer = await askName(`Create New Branch from '${ref.name}'`, 'Branch name', 'Create', { label: 'Checkout branch', checked: true })
  if (!answer) return
  await runJobs(
    chosen.map((root) => ({ root, action: { kind: 'branch', hash: ref.hashes[root], name: answer.name, checkout: answer.checked } })),
    'Creating branch…'
  )
}

async function intoFlow(kind: 'merge' | 'rebase', ref: TreeRef, candidates: string[]): Promise<void> {
  const verb = kind === 'merge' ? 'Merge' : 'Rebase'
  const chosen = await pickRepos(verb, `In which repository?`, candidates, 'Continue')
  if (!chosen) return
  const root = chosen[0]
  const branch = headOf(repoOf(root)!).branch
  const where = S.repos.length > 1 ? ` (${repoOf(root)!.label})` : ''
  if (kind === 'merge') {
    if (await confirm('Merge', `Merge ${ref.name} into ${branch}${where}? A conflict aborts the merge and leaves the branch as it is.`, 'Merge')) {
      await act(root, { kind: 'merge', ref: ref.full }, `Merging ${ref.name}…`)
    }
    return
  }
  const text = `Rebase ${branch}${where} onto ${ref.name}? Its own commits are replayed on top of ${ref.name}; a conflict aborts the rebase. Rewriting pushed commits requires a force push.`
  if (await confirm('Rebase', text, 'Rebase')) await act(root, { kind: 'rebaseOnto', ref: ref.full }, `Rebasing onto ${ref.name}…`)
}

async function renameFlow(ref: TreeRef): Promise<void> {
  const chosen = await pickRepos('Rename Branch', `In which repository should '${ref.name}' be renamed?`, ref.roots, 'Continue')
  if (!chosen) return
  const answer = await askName(`Rename '${ref.name}'`, 'New branch name', 'Rename')
  if (answer && answer.name !== ref.name) await act(chosen[0], { kind: 'renameBranch', name: ref.name, newName: answer.name }, 'Renaming…')
}

async function deleteFlow(ref: TreeRef, candidates: string[]): Promise<void> {
  const chosen = await pickRepos('Delete Branch', `Delete the local branch ${ref.name} in which repository?`, candidates, 'Delete', { all: true, danger: true })
  if (!chosen) return
  const plural = chosen.length > 1 ? ` in ${chosen.length} repositories` : ''
  if (!(await confirm('Delete Branch', `Delete the local branch ${ref.name}${plural}?`, 'Delete', true))) return
  const results = await runJobs(
    chosen.map((root) => ({ root, action: { kind: 'deleteBranch', name: ref.name } })),
    `Deleting ${ref.name}…`,
    { quietNeedsForce: true }
  )
  const unmerged = results.filter((r) => r.result.needsForce).map((r) => r.root)
  if (!unmerged.length) return
  const names = unmerged.map((r) => repoOf(r)?.label).join(', ')
  const text = `${ref.name} is not fully merged${S.repos.length > 1 ? ` in ${names}` : ''}: its commits that are in no other branch will be lost (git can still recover them for a while from the reflog). Delete it anyway?`
  if (await confirm('Branch Not Merged', text, 'Force Delete', true)) {
    await runJobs(unmerged.map((root) => ({ root, action: { kind: 'deleteBranch', name: ref.name, force: true, hash: ref.hashes[root] } })), `Deleting ${ref.name}…`)
  }
}
