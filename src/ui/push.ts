import type { ActionRequest, PushPlan, RepoInfo } from '../shared/protocol.ts'
import { api, errorMessage } from './api.ts'
import { askPush, busy, dialog } from './dialogs.ts'
import { h } from './dom.ts'
import { shortHash } from './format.ts'

type ReadyPlan = Extract<PushPlan, { ok: true }>
/** `warned`: the push worked, but git or the worker has something to say that must not vanish. */
type Summary = { ok: boolean; message: string; warned?: boolean }

const pushAction = (plan: ReadyPlan, force = false): ActionRequest => ({
  kind: 'push',
  branch: plan.branch,
  hash: plan.hash,
  remote: plan.remote,
  remoteBranch: plan.remoteBranch,
  setUpstream: plan.publish,
  ...(force ? { force, ...(plan.remoteHash ? { expect: plan.remoteHash } : {}) } : {})
})

async function check(root: string): Promise<PushPlan> {
  try {
    return await api.pushCheck(root)
  } catch (error) {
    return { ok: false, reason: errorMessage(error) }
  }
}

async function run(root: string, action: ActionRequest): Promise<Summary> {
  try {
    const result = await api.run(root, action)
    return { ok: result.ok, message: result.warning ? `${result.message}\n${result.warning}` : result.message, ...(result.warning ? { warned: true } : {}) }
  } catch (error) {
    return { ok: false, message: errorMessage(error) }
  }
}

/** Why a repository cannot be ticked in the dialog, or null when it can. */
export function pushBlocker(plan: PushPlan): { kind: 'upToDate' | 'pullFirst' | 'error'; text: string } | null {
  if (!plan.ok) return { kind: 'error', text: plan.reason }
  if (plan.lost.length) return { kind: 'pullFirst', text: `The remote has ${plan.lost.length}${plan.lost.length >= 50 ? '+' : ''} commit${plan.lost.length === 1 ? '' : 's'} this branch lacks: pull first` }
  if (!plan.commits.length && !plan.publish) return { kind: 'upToDate', text: 'Up to date' }
  return null
}

/**
 * Pushes the current branches of `repos`. One repository: the Push dialog. Several: one dialog listing each
 * (a checkbox, branch → remote/branch and its commits); never a force push from there.
 * Nothing is pushed before the person confirms. Resolves to a summary for a banner, or null when cancelled.
 */
export async function pushFlow(repos: RepoInfo[]): Promise<Summary | null> {
  if (!repos.length) return { ok: true, message: 'Nothing to push.' }
  const done = busy('Checking what to push…')
  let plans: PushPlan[]
  try {
    plans = await Promise.all(repos.map((repo) => check(repo.root)))
  } finally {
    done()
  }
  if (repos.length === 1) {
    const [repo] = repos
    const first = plans[0]
    if (!first.ok) return { ok: false, message: `${repo.name}: ${first.reason}` }
    const choice = await askPush(first, (remote, remoteBranch) => api.pushCheck(repo.root, remote, remoteBranch))
    if (!choice) return null
    const stop = busy(choice.force ? 'Force pushing…' : 'Pushing…')
    try {
      const result = await run(repo.root, pushAction(choice.plan, choice.force))
      return result
    } finally {
      stop()
    }
  }

  const rows = repos.map((repo, i) => ({ repo, plan: plans[i], blocker: pushBlocker(plans[i]), box: h('input', { type: 'checkbox' }) as HTMLInputElement }))
  const list = h('div', { class: 'push-repos' })
  for (const row of rows) {
    const plan = row.plan
    row.box.checked = !row.blocker
    row.box.disabled = Boolean(row.blocker)
    const target = plan.ok ? `${plan.branch} → ${plan.remote}/${plan.remoteBranch}` : ''
    const commits = plan.ok ? plan.commits : []
    list.append(
      h(
        'div',
        { class: `push-repo${row.blocker ? ` blocked ${row.blocker.kind}` : ''}` },
        h(
          'label',
          { class: 'checkbox push-repo-head' },
          row.box,
          h('strong', null, row.repo.name),
          h('span', { class: 'mono muted push-target-text', title: target }, target),
          row.blocker ? h('span', { class: 'push-note' }, row.blocker.kind === 'error' ? row.blocker.text : row.blocker.kind === 'upToDate' ? 'Up to date' : 'Pull first') : null
        ),
        row.blocker && row.blocker.kind === 'pullFirst' ? h('div', { class: 'muted push-why' }, row.blocker.text) : null,
        plan.ok && plan.publish ? h('div', { class: 'muted push-why' }, `Publishes ${plan.branch} as ${plan.remote}/${plan.remoteBranch}.`) : null,
        ...commits.slice(0, 6).map((c) => h('div', { class: 'file' }, h('span', { class: 'mono muted' }, shortHash(c.hash)), h('span', { class: 'name', title: c.subject }, c.subject))),
        commits.length > 6 || (plan.ok && plan.more) ? h('div', { class: 'muted push-why' }, `… and ${plan.ok && plan.more ? 'more' : commits.length - 6 + ' more'}`) : null
      )
    )
  }
  const anyReady = rows.some((r) => !r.blocker)
  const result = await dialog<string>({
    title: 'Push',
    wide: true,
    body: [anyReady ? 'Choose the repositories to push. Commits are sent as they are; nothing is forced.' : 'Nothing can be pushed right now.', list],
    buttons: [{ label: 'Cancel', value: null as unknown as string }, { label: 'Push', value: 'ok', kind: 'primary' }],
    validate: () => (rows.some((r) => r.box.checked && !r.blocker) ? null : 'Check a repository to push.')
  })
  if (!result) return null
  const chosen = rows.filter((r) => r.box.checked && !r.blocker && r.plan.ok)
  const lines: string[] = []
  let ok = true
  let warned = false
  const stop = busy('Pushing…')
  try {
    for (const row of chosen) {
      const outcome = await run(row.repo.root, pushAction(row.plan as ReadyPlan))
      if (!outcome.ok) ok = false
      if (outcome.warned) warned = true
      lines.push(`${row.repo.name}: ${outcome.ok ? '' : 'FAILED. '}${outcome.message}`)
    }
  } finally {
    stop()
  }
  return { ok, message: lines.join('\n'), ...(warned ? { warned } : {}) }
}
