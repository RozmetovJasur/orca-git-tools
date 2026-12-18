// Dialogs of the commit panel: file lists for dangerous actions, the stash form, results of git, progress.
import { dialog } from '../dialogs.ts'
import { h } from '../dom.ts'

export interface FileGroup {
  name: string
  paths: string[]
}

const SHOWN = 20

/** Lists up to 20 files in all (with a count of the rest), grouped by repository when there are several. */
export function fileList(groups: FileGroup[]): HTMLElement {
  let left = SHOWN
  const total = groups.reduce((n, g) => n + g.paths.length, 0)
  const parts: HTMLElement[] = []
  for (const group of groups) {
    if (!group.paths.length) continue
    if (groups.length > 1) parts.push(h('div', { class: 'files-title' }, `${group.name} (${group.paths.length})`))
    const shown = group.paths.slice(0, Math.max(0, left))
    left -= shown.length
    parts.push(...shown.map((p) => h('div', { class: 'file mono', title: p }, h('span', { class: 'name' }, p))))
  }
  const shownCount = SHOWN - Math.max(0, left)
  if (total > shownCount) parts.push(h('div', { class: 'muted' }, `… and ${total - shownCount} more`))
  return h('div', { class: 'push-list' }, ...parts)
}

/** A danger dialog naming the files; true when the person confirms. */
export async function confirmFiles(title: string, intro: string, groups: FileGroup[], ok: string, notes: string[] = []): Promise<boolean> {
  const total = groups.reduce((n, g) => n + g.paths.length, 0)
  const result = await dialog<boolean>({
    title,
    body: [`${intro} (${total} file${total === 1 ? '' : 's'})`, fileList(groups), ...notes.map((n) => h('div', { class: 'muted' }, n))],
    buttons: [{ label: 'Cancel', value: null as unknown as boolean }, { label: ok, value: true, kind: 'danger' }]
  })
  return result === true
}

export interface StashChoice {
  message: string
  includeUntracked: boolean
  /** Only the checked files, or every change. */
  scope: 'checked' | 'all'
}

export async function askStash(checkedCount: number, allCount: number): Promise<StashChoice | null> {
  const message = h('input', { class: 'field', spellcheck: false, placeholder: 'Message (optional)' }) as HTMLInputElement
  const untracked = h('input', { type: 'checkbox' }) as HTMLInputElement
  let scope: 'checked' | 'all' = checkedCount > 0 ? 'checked' : 'all'
  const radio = (value: 'checked' | 'all', label: string, disabled = false) =>
    h('label', { class: 'checkbox' }, h('input', { type: 'radio', name: 'scope', checked: scope === value, disabled, onchange: () => (scope = value) }), label)
  const result = await dialog<string>({
    title: 'Stash Changes',
    body: [
      'Puts the changes aside and restores the files to HEAD. Bring them back from the Stash tab.',
      message,
      h('label', { class: 'checkbox' }, untracked, 'Include unversioned files'),
      radio('checked', `Only the checked files (${checkedCount})`, checkedCount === 0),
      radio('all', `All changes (${allCount})`)
    ],
    buttons: [{ label: 'Cancel', value: null as unknown as string }, { label: 'Stash', value: 'ok', kind: 'primary' }],
    focus: message
  })
  return result ? { message: message.value.trim(), includeUntracked: untracked.checked, scope } : null
}

export interface RepoOutcome {
  name: string
  ok: boolean
  message: string
}

/** What git (or a hook) said, per repository: several lines, scrollable. */
export async function showOutcomes(title: string, outcomes: RepoOutcome[]): Promise<void> {
  await dialog<string>({
    title,
    wide: true,
    body: outcomes.map((o) =>
      h(
        'div',
        { class: `outcome ${o.ok ? 'ok' : 'failed'}` },
        h('div', { class: 'outcome-head' }, h('span', { class: 'outcome-mark' }, o.ok ? '✓' : '✗'), h('strong', null, o.name)),
        h('pre', { class: 'output' }, o.message || (o.ok ? 'Done.' : 'Failed without a message.'))
      )
    ),
    buttons: [{ label: 'Close', value: 'ok', kind: 'primary' }]
  })
}

/** A full-panel progress notice with a Cancel button; returns the closer. */
export function progress(text: string, onCancel?: () => void): { set(text: string): void; close(): void } {
  const label = h('span', null, text)
  const cancel = onCancel ? h('button', { class: 'btn small', onclick: () => ((cancel as HTMLButtonElement).disabled = true, onCancel()) }, 'Cancel') : null
  const el = h('div', { class: 'busy' }, h('div', { class: 'pill' }, h('div', { class: 'spin' }), label, cancel))
  document.body.append(el)
  return { set: (t) => (label.textContent = t), close: () => el.remove() }
}
