import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ChangedFile, ChangesResult } from '../shared/protocol.ts'
import { checkedPaths, groupOf, isChecked, newCheckState, reconcile, setChecked } from './commit/checks.ts'
import { countLine, planCommit, type PlanRepo } from './commit/plan.ts'
import { buildRepoView, defaultExpanded, dirId, flatten, groupId, repoId, rowPaths } from './commit/tree.ts'

const f = (path: string, status: ChangedFile['status'] = 'M'): ChangedFile => ({ path, status })
const changes = (files: ChangedFile[], operation: ChangesResult['operation'] = null): ChangesResult => ({
  head: { branch: 'main', hash: 'a'.repeat(40) },
  operation,
  files,
  truncated: false,
  stamp: String(files.length)
})

test('first listing: tracked checked, unversioned unchecked, conflicts never', () => {
  const s = newCheckState()
  reconcile(s, '/r', [f('a'), f('b', 'A'), f('c', '?'), f('d', 'U')])
  assert.deepEqual(['a', 'b', 'c', 'd'].map((p) => isChecked(s, '/r', p)), [true, true, false, false])
  setChecked(s, '/r', ['d', 'c'], true)
  assert.equal(isChecked(s, '/r', 'd'), false)
  assert.equal(isChecked(s, '/r', 'c'), true)
})

test('a choice survives a refresh', () => {
  const s = newCheckState()
  reconcile(s, '/r', [f('a'), f('b')])
  setChecked(s, '/r', ['a'], false)
  reconcile(s, '/r', [f('a'), f('b')])
  assert.deepEqual([isChecked(s, '/r', 'a'), isChecked(s, '/r', 'b')], [false, true])
})

test('a new tracked file is checked only when its group was fully checked', () => {
  const s = newCheckState()
  reconcile(s, '/r', [f('a'), f('b')])
  reconcile(s, '/r', [f('a'), f('b'), f('c')])
  assert.equal(isChecked(s, '/r', 'c'), true)
  setChecked(s, '/r', ['a'], false)
  reconcile(s, '/r', [f('a'), f('b'), f('c'), f('d')])
  assert.equal(isChecked(s, '/r', 'd'), false)
  assert.equal(isChecked(s, '/r', 'c'), true)
})

test('a new unversioned file stays unchecked; a vanished file is forgotten', () => {
  const s = newCheckState()
  reconcile(s, '/r', [f('a')])
  reconcile(s, '/r', [f('a'), f('u', '?')])
  assert.equal(isChecked(s, '/r', 'u'), false)
  reconcile(s, '/r', [f('u', '?')])
  assert.equal(isChecked(s, '/r', 'a'), false)
  reconcile(s, '/r', [f('a'), f('u', '?')])
  assert.equal(isChecked(s, '/r', 'a'), true)
})

test('a file that moves from conflicts to changes follows the default rule', () => {
  const s = newCheckState()
  reconcile(s, '/r', [f('a', 'U')])
  reconcile(s, '/r', [f('a')])
  assert.equal(isChecked(s, '/r', 'a'), true)
  assert.equal(groupOf(f('a', 'U')), 'conflicts')
})

test('repositories are independent', () => {
  const s = newCheckState()
  reconcile(s, '/x', [f('a')])
  reconcile(s, '/y', [f('a')])
  setChecked(s, '/x', ['a'], false)
  assert.equal(isChecked(s, '/y', 'a'), true)
  assert.deepEqual(checkedPaths(s, '/y', [f('a'), f('b')]), ['a'])
})

test('flatten: groups, folded unversioned group, tri-state', () => {
  const files = [f('src/a.ts'), f('src/b.ts'), f('README.md'), f('tmp/x', '?'), f('z', 'U')]
  const s = newCheckState()
  reconcile(s, '/r', files)
  const view = buildRepoView('/r', 'r', changes(files))
  const exp = new Map<string, boolean>()
  let rows = flatten({ views: [view], checks: s, expansion: exp, showRepos: false })
  assert.deepEqual(rows.map((r) => (r.kind === 'file' ? r.file.path : r.kind === 'group' ? r.label : `dir:${r.kind === 'dir' ? r.name : ''}`)), [
    'Conflicts', 'z', 'Changes', 'dir:src', 'src/a.ts', 'src/b.ts', 'README.md', 'Unversioned Files'
  ])
  setChecked(s, '/r', ['src/a.ts'], false)
  rows = flatten({ views: [view], checks: s, expansion: exp, showRepos: false })
  const dir = rows.find((r) => r.kind === 'dir')!
  const group = rows.find((r) => r.kind === 'group' && r.group === 'changes')!
  assert.equal((dir as any).tri, 'some')
  assert.equal((group as any).tri, 'some')
  exp.set(groupId('/r', 'unversioned'), true)
  exp.set(dirId('/r', 'changes', 'src'), false)
  rows = flatten({ views: [view], checks: s, expansion: exp, showRepos: false })
  assert.ok(rows.some((r) => r.kind === 'file' && r.file.path === 'tmp/x'))
  assert.ok(!rows.some((r) => r.kind === 'file' && r.file.path === 'src/a.ts'))
  assert.equal(defaultExpanded(groupId('/r', 'unversioned')), false)
})

test('flatten with repository nodes, and rowPaths of a repository skip conflicts', () => {
  const a = buildRepoView('/a', 'a', changes([f('x'), f('y', 'U'), f('u', '?')]))
  const b = buildRepoView('/b', 'b', changes([f('z')]))
  const s = newCheckState()
  reconcile(s, '/a', a.changes.files)
  reconcile(s, '/b', b.changes.files)
  const rows = flatten({ views: [a, b], checks: s, expansion: new Map([[repoId('/b'), false]]), showRepos: true })
  assert.equal(rows.filter((r) => r.kind === 'repo').length, 2)
  assert.ok(!rows.some((r) => r.kind === 'file' && r.root === '/b'))
  const repoRow = rows[0]
  assert.deepEqual(rowPaths(a, repoRow, true)[0].paths, ['x'], 'ticking never takes unversioned files along')
  assert.deepEqual(rowPaths(a, repoRow, false)[0].paths.sort(), ['u', 'x'])
  assert.equal((repoRow as any).tri, 'all')
  setChecked(s, '/a', ['u'], true)
  setChecked(s, '/a', ['x'], false)
  assert.equal((flatten({ views: [a], checks: s, expansion: new Map(), showRepos: true })[0] as any).tri, 'some')
})

test('5000 files flatten quickly', () => {
  const files = Array.from({ length: 5000 }, (_, i) => f(`d${i % 40}/s${i % 7}/file${i}.ts`))
  const s = newCheckState()
  reconcile(s, '/r', files)
  const view = buildRepoView('/r', 'r', changes(files))
  const t = Date.now()
  for (let i = 0; i < 5; i++) flatten({ views: [view], checks: s, expansion: new Map(), showRepos: true })
  assert.ok(Date.now() - t < 1500, `took ${Date.now() - t} ms`)
  assert.equal(flatten({ views: [view], checks: s, expansion: new Map(), showRepos: false }).filter((r) => r.kind === 'file').length, 5000)
})

const repo = (over: Partial<PlanRepo> = {}): PlanRepo => ({ root: '/a', name: 'a', head: { branch: 'main', hash: 'h'.repeat(40) }, operation: null, tracked: 2, trackedChecked: 2, conflicts: 0, checked: ['x', 'y'], ...over })

test('planCommit: refusals explain themselves', () => {
  const bad = (r: ReturnType<typeof planCommit>) => (r.ok ? 'OK' : r.reason)
  assert.match(bad(planCommit([repo()], '  ', false, null)), /message/)
  assert.match(bad(planCommit([repo({ checked: [] })], 'm', false, null)), /Check the files/)
  assert.match(bad(planCommit([repo({ operation: 'rebase' })], 'm', false, null)), /rebase/)
  assert.match(bad(planCommit([repo({ operation: 'merge', trackedChecked: 1, checked: ['x'] })], 'm', false, null)), /all its tracked changes/)
  assert.match(bad(planCommit([repo({ operation: 'merge', conflicts: 1 })], 'm', false, null)), /conflicted/)
  assert.match(bad(planCommit([repo(), repo({ root: '/b', name: 'b' })], 'm', true, null)), /one repository/)
  assert.match(bad(planCommit([repo({ head: { branch: 'main', hash: null }, checked: [] })], 'm', true, null)), /no commit to amend/)
})

test('planCommit: one target per repository with checked files, amend without files', () => {
  const plan = planCommit([repo(), repo({ root: '/b', name: 'b', checked: [] }), repo({ root: '/c', name: 'c', checked: ['q'] })], 'msg', false, null)
  assert.ok(plan.ok)
  assert.deepEqual(plan.ok && plan.targets.map((t) => [t.root, t.paths]), [['/a', ['x', 'y']], ['/c', ['q']]])
  const amend = planCommit([repo({ checked: [] }), repo({ root: '/b', name: 'b', checked: [] })], 'msg', true, '/b')
  assert.ok(amend.ok)
  assert.deepEqual(amend.ok && amend.targets.map((t) => [t.root, t.paths, t.amend]), [['/b', [], true]])
  assert.equal(planCommit([repo({ checked: [] }), repo({ root: '/b', name: 'b', checked: [] })], 'm', true, null).ok, false)
  const merge = planCommit([repo({ operation: 'merge' })], 'm', false, null)
  assert.ok(merge.ok)
  assert.equal(countLine([repo(), repo({ root: '/b', checked: ['1'] })]), '3 files in 2 repositories')
  assert.equal(countLine([repo({ checked: ['x'] })]), '1 file in 1 repository')
})

test('git add elsewhere: a file that becomes tracked keeps its tick, whatever the other files do', () => {
  // everything ticked, an unticked unversioned file is added: it stays unticked
  let s = newCheckState()
  reconcile(s, '/r', [f('a'), f('u', '?')])
  reconcile(s, '/r', [f('a'), f('u', 'A')])
  assert.equal(isChecked(s, '/r', 'u'), false)
  assert.equal(isChecked(s, '/r', 'a'), true)
  // a ticked unversioned file is added while another tracked file is unticked: it stays ticked
  s = newCheckState()
  reconcile(s, '/r', [f('a'), f('u', '?')])
  setChecked(s, '/r', ['a'], false)
  setChecked(s, '/r', ['u'], true)
  reconcile(s, '/r', [f('a'), f('u', 'A')])
  assert.equal(isChecked(s, '/r', 'u'), true)
  assert.equal(isChecked(s, '/r', 'a'), false)
})

test('a file taken out of git loses its tick: a rolled back file must not be committed', () => {
  const s = newCheckState()
  reconcile(s, '/r', [f('a'), f('n', 'A')])
  assert.equal(isChecked(s, '/r', 'n'), true)
  reconcile(s, '/r', [f('a'), f('n', '?')])
  assert.equal(isChecked(s, '/r', 'n'), false)
  reconcile(s, '/r', [f('a'), f('n', 'A')])
  assert.equal(isChecked(s, '/r', 'n'), false)
})

test('planCommit: a merge without changes can be finished with no files', () => {
  const merge = repo({ operation: 'merge', tracked: 0, trackedChecked: 0, checked: [] })
  const plan = planCommit([merge], 'Merge', false, null)
  assert.ok(plan.ok)
  assert.deepEqual(plan.ok && plan.targets.map((t) => [t.root, t.paths, t.amend]), [['/a', [], false]])
  assert.equal(planCommit([repo({ operation: 'merge', tracked: 0, trackedChecked: 0, checked: [], conflicts: 1 })], 'Merge', false, null).ok, false)
  assert.equal(planCommit([repo({ operation: null, tracked: 0, trackedChecked: 0, checked: [] })], 'm', false, null).ok, false)
  assert.equal(planCommit([repo({ operation: 'rebase', tracked: 0, trackedChecked: 0, checked: [] })], 'm', false, null).ok, false)
  // files checked in another repository: the empty merge is not finished on the side
  const other = planCommit([merge, repo({ root: '/b', name: 'b' })], 'm', false, null)
  assert.deepEqual(other.ok && other.targets.map((t) => t.root), ['/b'])
})
