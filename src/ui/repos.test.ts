import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { RefsResult } from '../shared/protocol.ts'
import { assignColors, graphInputs, mergeRefs, repoFilter, repoLabels, REPO_COLORS, rowKey } from './repos.ts'

const ref = (name: string, kind: 'heads' | 'remotes' | 'tags' = 'heads', hash = 'h-' + name) => ({ name, full: `refs/${kind}/${name}`, hash })
const refs = (over: Partial<RefsResult>): RefsResult => ({
  head: { branch: 'main', hash: 'x' },
  status: { upstream: null, ahead: 0, behind: 0 },
  operation: null,
  locals: [],
  remotes: [],
  tags: [],
  users: [],
  me: null,
  ...over
})

test('refs merge by name, remembering which repositories have each', () => {
  const merged = mergeRefs([
    { root: '/w/api', refs: refs({ locals: [ref('main'), ref('feature/x')], tags: [ref('v1', 'tags')], users: ['Ada', 'Bob'], me: 'Ada' }) },
    { root: '/w/web', refs: refs({ locals: [ref('main', 'heads', 'web-main')], remotes: [ref('origin/main', 'remotes')], users: ['Bob', 'Cy'], me: 'Ada' }) },
    { root: '/w/broken', refs: null }
  ])
  assert.equal(merged.total, 2)
  assert.deepEqual(merged.locals.map((l) => [l.name, l.roots]), [['feature/x', ['/w/api']], ['main', ['/w/api', '/w/web']]])
  assert.equal(merged.locals[1].hashes['/w/web'], 'web-main')
  assert.deepEqual(merged.remotes.map((l) => l.roots), [['/w/web']])
  assert.deepEqual(merged.tags.map((t) => t.name), ['v1'])
  assert.deepEqual(merged.users, ['Ada', 'Bob', 'Cy'])
  assert.deepEqual(merged.me, ['Ada'])
  assert.deepEqual(merged.head, ['/w/api', '/w/web'])
})

test('one repository keeps the order of its own refs', () => {
  const merged = mergeRefs([{ root: '/w', refs: refs({ locals: [ref('zeta'), ref('alpha')] }) }])
  assert.deepEqual(merged.locals.map((l) => l.name), ['zeta', 'alpha'])
})

test('colours stay with their repository and new ones take a free colour', () => {
  const first = assignColors(new Map(), ['a', 'b', 'c'])
  assert.deepEqual([...first.values()], [0, 1, 2])
  const next = assignColors(first, ['c', 'd', 'a'])
  assert.equal(next.get('c'), 2)
  assert.equal(next.get('a'), 0)
  assert.equal(next.get('d'), 1)
  const many = assignColors(new Map(), Array.from({ length: REPO_COLORS + 2 }, (_, i) => `r${i}`))
  assert.equal(new Set([...many.values()].slice(0, REPO_COLORS)).size, REPO_COLORS)
})

test('labels fall back to the relative path when names collide', () => {
  assert.deepEqual(repoLabels([{ root: '/w/a', name: 'app', rel: 'a' }, { root: '/w/b/app', name: 'app', rel: 'b/app' }, { root: '/w/c', name: 'c', rel: 'c' }]), ['a', 'b/app', 'c'])
})

test('each repository is filtered by the chosen refs it has, or shows nothing', () => {
  const api = refs({ locals: [ref('main'), ref('feature/x')] })
  const web = refs({ locals: [ref('main')], head: { branch: null, hash: null } })
  const filter = { branches: ['refs/heads/feature/x', 'refs/heads/main'], text: 'fix', users: [], paths: ['src'] }
  assert.deepEqual(repoFilter('/api', filter, api, null), { text: 'fix', paths: ['src'], branches: ['refs/heads/feature/x', 'refs/heads/main'] })
  assert.deepEqual(repoFilter('/web', filter, web, null)?.branches, ['refs/heads/main'])
  assert.equal(repoFilter('/web', { branches: ['refs/heads/feature/x'] }, web, null), null)
  assert.equal(repoFilter('/web', { branches: ['HEAD'] }, web, null), null)
  assert.deepEqual(repoFilter('/api', { branches: ['HEAD'] }, api, null), { branches: ['HEAD'] })
})

test('the repository filter and a file history switch other repositories off; no key is undefined', () => {
  const r = refs({})
  assert.equal(repoFilter('/a', { repos: ['/b'] }, r, null), null)
  assert.deepEqual(repoFilter('/b', { repos: ['/b'] }, r, null), {})
  assert.equal(repoFilter('/a', {}, r, { root: '/b', path: 'x.js' }), null)
  assert.deepEqual(repoFilter('/b', { paths: ['src'], since: 5 }, r, { root: '/b', path: 'x.js' }), { since: 5, follow: 'x.js' })
  for (const value of Object.values(repoFilter('/a', { text: '', users: [], since: undefined }, r, null)!)) assert.notEqual(value, undefined)
  assert.deepEqual(repoFilter('/a', { text: '', users: [], since: undefined }, r, null), {})
})

test('clones share hashes but not graph keys', () => {
  const inputs = graphInputs([
    { root: '/a', key: rowKey('/a', 'c1'), hash: 'c1', parents: ['p'] },
    { root: '/b', key: rowKey('/b', 'c1'), hash: 'c1', parents: ['p'] }
  ] as never)
  assert.notEqual(inputs[0].hash, inputs[1].hash)
  assert.equal(inputs[0].parents[0], rowKey('/a', 'p'))
})

test('an extra row of a hash search does not count towards the next skip, and is never joined twice', async () => {
  const { pageSkip, joinPage } = await import('./repos.ts')
  const first = [{ hash: 'e', extra: true }, { hash: 'a' }, { hash: 'b' }]
  assert.equal(pageSkip(first), 2)
  const joined = joinPage(first, [{ hash: 'c' }, { hash: 'e' }, { hash: 'a' }])
  assert.deepEqual(joined.map((r) => r.hash), ['e', 'a', 'b', 'c'])
  assert.equal(pageSkip(joined), 3)
})
