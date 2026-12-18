// The message banner (action results) and the strip of standing problems (a repository that failed, an operation in progress).
import { h, icon } from './dom.ts'
import { S, shownRepos } from './logstate.ts'
import { operationOf } from './repos.ts'

const bannerText = h('div', { class: 'text' })
const bannerActions = h('div', { style: 'display:flex;gap:12px' })
export const bannerEl = h(
  'div',
  { class: 'banner', role: 'status' },
  bannerText,
  bannerActions,
  h('button', { class: 'tool', title: 'Dismiss', 'aria-label': 'Dismiss', onclick: () => hideBanner() }, icon('close'))
)

/** Standing problems, one line each; shown under the banner until they are gone. */
export const problemsEl = h('div', { class: 'problems', role: 'status' })

let bannerTimer: ReturnType<typeof setTimeout> | undefined

export function showBanner(text: string, kind: 'success' | 'error' | 'info', actions: { label: string; run: () => void }[] = [], sticky = false): void {
  clearTimeout(bannerTimer)
  bannerEl.className = `banner show ${kind}`
  bannerText.textContent = text
  bannerActions.replaceChildren(
    ...actions.map((a) =>
      h(
        'button',
        {
          class: 'link',
          onclick: () => {
            hideBanner()
            a.run()
          }
        },
        a.label
      )
    )
  )
  if (!sticky && kind !== 'error') bannerTimer = setTimeout(hideBanner, actions.length ? 15_000 : 6_000)
}

export function hideBanner(): void {
  clearTimeout(bannerTimer)
  bannerEl.className = 'banner'
}

/** Rebuilds the problems strip from the state; `retry` reloads one repository. */
export function renderProblems(retry: (root: string) => void): void {
  const lines: HTMLElement[] = []
  const line = (kind: 'error' | 'info', text: string, root?: string) =>
    lines.push(
      h(
        'div',
        { class: `problem ${kind}` },
        icon(kind === 'error' ? 'warning' : 'filter'),
        h('span', { class: 'text' }, text),
        root ? h('button', { class: 'link', onclick: () => retry(root) }, 'Retry') : null
      )
    )
  const named = (label: string) => (S.repos.length > 1 ? ` of ${label}` : '')
  const operations: string[] = []
  for (const repo of S.repos) {
    const root = repo.info.root
    const src = S.sources.get(root)
    if (src?.error) line('error', `Could not load the log${named(repo.label)}: ${src.error}`, root)
    else if (src?.moreError) line('error', `Could not load more commits${named(repo.label)}: ${src.moreError}`, root)
    if (repo.refsError) line('error', `Could not read the branches${named(repo.label)}: ${repo.refsError}`, root)
    const operation = operationOf(repo)
    if (operation && shownRepos().includes(repo)) operations.push(`${operation}${S.repos.length > 1 ? ` (${repo.label})` : ''}`)
  }
  if (operations.length) {
    line('info', `In progress: ${operations.join(', ')}. History rewrites are disabled until it is finished or aborted.`)
  }
  for (const note of S.notes) line('info', note)
  for (const repo of S.skipped) line('info', `${repo.rel} was left out: ${repo.reason}.`)
  if (S.truncated) line('info', 'This workspace holds more repositories than can be listed: only some are shown.')
  problemsEl.replaceChildren(...lines)
  problemsEl.classList.toggle('show', lines.length > 0)
}
