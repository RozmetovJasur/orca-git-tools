import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mergeSources, type Source } from './merge.ts'

const rows = (...times: number[]) => times.map((commitTime) => ({ commitTime }))
const src = (id: string, times: number[], hasMore = false, failed = false): Source<{ commitTime: number }> => ({ id, rows: rows(...times), hasMore, failed })
const order = (m: ReturnType<typeof mergeSources>) => m.rows.map((r) => `${r.id}${r.row.commitTime}`)

test('merges by commit time, newest first, ties to the earlier repository', () => {
  const m = mergeSources([src('a', [9, 5, 1]), src('b', [7, 5, 2])])
  assert.deepEqual(order(m), ['a9', 'b7', 'a5', 'b5', 'b2', 'a1'])
  assert.deepEqual(m.needs, [])
  assert.equal(m.hidden, 0)
})

test('a repository keeps its own order when a clock is skewed', () => {
  // a's second commit claims to be newer than its first: it must still come after it.
  const m = mergeSources([src('a', [5, 8, 3]), src('b', [6, 4])])
  assert.deepEqual(order(m), ['b6', 'a5', 'a8', 'b4', 'a3'])
  assert.deepEqual(order(m).filter((x) => x.startsWith('a')), ['a5', 'a8', 'a3'])
  assert.deepEqual(order(m).filter((x) => x.startsWith('b')), ['b6', 'b4'])
})

test('rows stop where a repository that has more ran out of loaded rows', () => {
  const m = mergeSources([src('a', [9, 8, 7, 6], true), src('b', [10, 5], true)])
  // a runs out of loaded rows after 6 while it has more: b's 5 stays hidden, as a's next page could hold something newer.
  assert.deepEqual(order(m), ['b10', 'a9', 'a8', 'a7', 'a6'])
  assert.deepEqual(m.needs, ['a'])
  assert.equal(m.hidden, 1)
  const stuck = mergeSources([src('a', [9, 8], true), src('b', [10, 5, 4], false)])
  assert.deepEqual(order(stuck), ['b10'].concat(['a9', 'a8']))
  assert.deepEqual(stuck.needs, ['a'])
  assert.equal(stuck.hidden, 2)
})

test('an exhausted repository does not hold the others back', () => {
  const m = mergeSources([src('a', [3], false), src('b', [9, 8, 7], true)])
  assert.deepEqual(order(m), ['b9', 'b8', 'b7'])
  assert.deepEqual(m.needs, ['b'])
  assert.equal(m.hidden, 1)
})

test('a repository whose filter matched nothing is simply absent', () => {
  const m = mergeSources([src('a', [], false), src('b', [4, 2])])
  assert.deepEqual(order(m), ['b4', 'b2'])
  assert.deepEqual(m.needs, [])
})

test('an unloaded repository blocks everything until it answers', () => {
  const m = mergeSources([src('a', [9, 8]), src('b', [], true)])
  assert.deepEqual(m.rows, [])
  assert.deepEqual(m.needs, ['b'])
  assert.equal(m.hidden, 2)
})

test('a failed repository is skipped, even when it claims to have more', () => {
  const m = mergeSources([src('a', [3, 1]), src('b', [], true, true)])
  assert.deepEqual(order(m), ['a3', 'a1'])
  assert.deepEqual(m.needs, [])
})

test('nothing at all merges to nothing', () => {
  assert.deepEqual(mergeSources([]), { rows: [], needs: [], hidden: 0 })
})
