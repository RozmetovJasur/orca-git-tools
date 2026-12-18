import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import type { ActionRequest } from '../shared/protocol.ts'
import { checkRewrite, runAction as runExpecting } from './actions.ts'
import { createGit, type Git } from './git.ts'
import { readDetails, readHead, readLogPage, readRefs, readSelectionFiles } from './log.ts'
import { checkPush } from './push.ts'
import { readFileDiff } from './diff.ts'
import { createPatch } from './patch.ts'
import { diffAnchorName, validDiffRequest, writeDiffAnchor } from './difftab.ts'

/** As a page does: the action is for what is checked out right now. */
const runAction = async (git: Git, root: string, action: ActionRequest) => runExpecting(git, root, action, await readHead(git))

const dirs: string[] = []
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })))

function sh(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

/** A repository with commits c1..cN (each adding fN.txt), returning hashes oldest first. */
function repo(count: number): { root: string; hashes: string[] } {
  const root = mkdtempSync(join(tmpdir(), 'git-log-test-'))
  dirs.push(root)
  sh(root, 'init', '-q', '-b', 'main')
  sh(root, 'config', 'user.name', 'Tester')
  sh(root, 'config', 'user.email', 'tester@example.com')
  sh(root, 'config', 'commit.gpgsign', 'false')
  sh(root, 'config', 'core.autocrlf', 'false')
  const hashes: string[] = []
  for (let i = 1; i <= count; i++) {
    writeFileSync(join(root, `f${i}.txt`), `${i}\n`)
    sh(root, 'add', '.')
    sh(root, 'commit', '-q', '-m', `c${i}`, '-m', `body ${i}`)
    hashes.push(sh(root, 'rev-parse', 'HEAD'))
  }
  return { root, hashes }
}

const subjects = (root: string) => sh(root, 'log', '--format=%s').split('\n')
const files = (root: string) => sh(root, 'ls-tree', '--name-only', 'HEAD').split('\n')

test('squash folds the selected commits into the oldest with the new message', async () => {
  const { root, hashes } = repo(4)
  const git = createGit(root)
  const result = await runAction(git, root, { kind: 'squash', hashes: [hashes[3], hashes[1]], message: 'squashed\n\nall of it' })
  assert.equal(result.ok, true, result.message)
  assert.deepEqual(subjects(root), ['c3', 'squashed', 'c1'])
  assert.equal(sh(root, 'log', '-1', '--skip=1', '--format=%B'), 'squashed\n\nall of it')
  assert.deepEqual(files(root), ['f1.txt', 'f2.txt', 'f3.txt', 'f4.txt'])
  assert.equal(result.previousHead, hashes[3])
})

test('drop removes commits and keeps the rest', async () => {
  const { root, hashes } = repo(4)
  const result = await runAction(createGit(root), root, { kind: 'drop', hashes: [hashes[1], hashes[2]] })
  assert.equal(result.ok, true, result.message)
  assert.deepEqual(subjects(root), ['c4', 'c1'])
  assert.deepEqual(files(root), ['f1.txt', 'f4.txt'])
})

test('fixup of one commit folds it into its parent and keeps the parent message', async () => {
  const { root, hashes } = repo(3)
  const result = await runAction(createGit(root), root, { kind: 'fixup', hashes: [hashes[2]] })
  assert.equal(result.ok, true, result.message)
  assert.deepEqual(subjects(root), ['c2', 'c1'])
  assert.deepEqual(files(root), ['f1.txt', 'f2.txt', 'f3.txt'])
})

test('reword changes one message, including the root commit', async () => {
  const { root, hashes } = repo(2)
  const result = await runAction(createGit(root), root, { kind: 'reword', hash: hashes[0], message: 'first!' })
  assert.equal(result.ok, true, result.message)
  assert.deepEqual(subjects(root), ['c2', 'first!'])
})

test('interactive rebase reorders, squashes with combined message and drops', async () => {
  const { root, hashes } = repo(4)
  const result = await runAction(createGit(root), root, {
    kind: 'rebase',
    plan: [
      { hash: hashes[1], action: 'pick' },
      { hash: hashes[3], action: 'squash' },
      { hash: hashes[2], action: 'drop' }
    ]
  })
  assert.equal(result.ok, true, result.message)
  assert.deepEqual(subjects(root), ['c2', 'c1'])
  assert.equal(sh(root, 'log', '-1', '--format=%B'), 'c2\n\nbody 2\n\nc4\n\nbody 4')
  assert.deepEqual(files(root), ['f1.txt', 'f2.txt', 'f4.txt'])
})

test('a conflicting rebase is aborted and the branch is left untouched', async () => {
  const { root, hashes } = repo(1)
  writeFileSync(join(root, 'f1.txt'), 'a\n')
  sh(root, 'commit', '-qam', 'edit a')
  writeFileSync(join(root, 'f1.txt'), 'b\n')
  sh(root, 'commit', '-qam', 'edit b')
  const head = sh(root, 'rev-parse', 'HEAD')
  const edits = sh(root, 'log', '--format=%H', '-n2').split('\n')
  const result = await runAction(createGit(root), root, { kind: 'drop', hashes: [edits[1]] })
  assert.equal(result.ok, false)
  assert.match(result.message, /aborted/)
  assert.equal(sh(root, 'rev-parse', 'HEAD'), head)
  assert.equal(sh(root, 'status', '--porcelain'), '')
  assert.ok(hashes[0])
})

test('uncommitted changes survive a rewrite (autostash)', async () => {
  const { root, hashes } = repo(3)
  writeFileSync(join(root, 'f1.txt'), 'dirty\n')
  const result = await runAction(createGit(root), root, { kind: 'drop', hashes: [hashes[1]] })
  assert.equal(result.ok, true, result.message)
  assert.equal(sh(root, 'status', '--porcelain'), 'M f1.txt')
})

test('checkRewrite refuses merges and reports pushed commits', async () => {
  const { root, hashes } = repo(3)
  const git = createGit(root)
  sh(root, 'update-ref', 'refs/remotes/origin/main', hashes[1])
  const pushed = await checkRewrite(git, 'drop', [hashes[2]])
  assert.deepEqual(pushed, { ok: true, pushed: [], commits: [{ hash: hashes[2], subject: 'c3', message: 'c3\n\nbody 3' }] })
  const old = await checkRewrite(git, 'drop', [hashes[0]])
  assert.equal(old.ok && old.pushed.join(), 'origin/main')
  sh(root, 'checkout', '-qb', 'side', hashes[0])
  writeFileSync(join(root, 'side.txt'), 'side\n')
  sh(root, 'add', '.')
  sh(root, 'commit', '-qm', 'side')
  sh(root, 'checkout', '-q', 'main')
  sh(root, 'merge', '-q', '--no-ff', '-m', 'merge side', 'side')
  const merged = await checkRewrite(git, 'drop', [hashes[1]])
  assert.equal(merged.ok, false)
  const undo = await checkRewrite(git, 'undo', [hashes[1]])
  assert.equal(undo.ok, false)
})

test('undo, reset, branch, tag, cherry-pick and revert', async () => {
  const { root, hashes } = repo(3)
  const git = createGit(root)
  assert.equal((await runAction(git, root, { kind: 'undo', hash: hashes[2] })).ok, true)
  assert.equal(sh(root, 'status', '--porcelain'), 'A  f3.txt')
  assert.equal((await runAction(git, root, { kind: 'reset', hash: hashes[1], mode: 'hard' })).ok, true)
  assert.equal((await runAction(git, root, { kind: 'tag', hash: hashes[0], name: 'v1' })).ok, true)
  assert.equal((await runAction(git, root, { kind: 'branch', hash: hashes[0], name: 'feature/x', checkout: true })).ok, true)
  assert.equal(sh(root, 'branch', '--show-current'), 'feature/x')
  assert.equal((await runAction(git, root, { kind: 'cherryPick', hashes: [hashes[1]] })).ok, true)
  assert.deepEqual(subjects(root), ['c2', 'c1'])
  assert.equal((await runAction(git, root, { kind: 'revert', hashes: [sh(root, 'rev-parse', 'HEAD')] })).ok, true)
  assert.match(subjects(root)[0], /^Revert "c2"/)
  assert.equal((await runAction(git, root, { kind: 'branch', hash: hashes[0], name: 'bad name', checkout: false })).ok, false)
  assert.equal((await runAction(git, root, { kind: 'checkout', target: 'main' })).ok, true)
  assert.equal(sh(root, 'branch', '--show-current'), 'main')
})

test('log pages, filters, refs and details', async () => {
  const { root, hashes } = repo(5)
  const git = createGit(root)
  sh(root, 'tag', 'v1', hashes[0])
  const first = await readLogPage(git, {}, 0, 3)
  assert.equal(first.commits.length, 3)
  assert.equal(first.hasMore, true)
  assert.deepEqual(first.commits[0].refs, ['refs/heads/main'])
  const rest = await readLogPage(git, {}, 3, 3)
  assert.equal(rest.hasMore, false)
  assert.deepEqual(rest.commits.at(-1)?.refs, ['refs/tags/v1'])
  assert.deepEqual((await readLogPage(git, { text: 'C3' }, 0, 50)).commits.map((c) => c.subject), ['c3'])
  assert.deepEqual((await readLogPage(git, { text: 'C3', matchCase: true }, 0, 50)).commits, [])
  assert.deepEqual((await readLogPage(git, { text: 'c[12]', regex: true }, 0, 50)).commits.map((c) => c.subject), ['c2', 'c1'])
  assert.deepEqual((await readLogPage(git, { text: hashes[3].slice(0, 8) }, 0, 50)).commits.map((c) => c.subject), ['c4'])
  assert.deepEqual((await readLogPage(git, { paths: ['f2.txt'] }, 0, 50)).commits.map((c) => c.subject), ['c2'])
  assert.equal((await readLogPage(git, { users: ['Nobody'] }, 0, 50)).commits.length, 0)
  assert.equal((await readLogPage(git, { users: ['Tester'], branches: ['v1'] }, 0, 50)).commits.length, 1)
  const refs = await readRefs(git)
  assert.equal(refs.head.branch, 'main')
  assert.deepEqual(refs.locals.map((r) => r.name), ['main'])
  assert.deepEqual(refs.tags.map((r) => r.name), ['v1'])
  assert.deepEqual(refs.users, ['Tester'])
  const details = await readDetails(git, hashes[1])
  assert.equal(details.message, 'c2\n\nbody 2')
  assert.deepEqual(details.files, [{ status: 'A', path: 'f2.txt' }])
  assert.deepEqual(details.branches, ['main'])
})

test('an empty repository has an empty log', async () => {
  const root = mkdtempSync(join(tmpdir(), 'git-log-test-'))
  dirs.push(root)
  sh(root, 'init', '-q')
  assert.deepEqual(await readLogPage(createGit(root), {}, 0, 10), { commits: [], hasMore: false })
})

test('file diff covers modified, renamed, binary and root-commit files with line numbers', async () => {
  const { root, hashes } = repo(1)
  const git = createGit(root)
  const first = await readFileDiff(git, hashes[0], 'f1.txt')
  assert.deepEqual(first.hunks.map((x) => x.lines), [[{ kind: '+', text: '1', new: 1 }]])

  writeFileSync(join(root, 'f1.txt'), 'one\n2\n3\n4\n5\n6\n7\n8\nnine\n')
  sh(root, 'commit', '-qam', 'edit')
  const edit = await readFileDiff(git, sh(root, 'rev-parse', 'HEAD'), 'f1.txt')
  assert.equal(edit.binary, false)
  assert.deepEqual(edit.hunks[0].lines.slice(0, 3), [
    { kind: '-', text: '1', old: 1 },
    { kind: '+', text: 'one', new: 1 },
    { kind: '+', text: '2', new: 2 }
  ])
  assert.deepEqual(edit.hunks.at(-1)!.lines.at(-1), { kind: '+', text: 'nine', new: 9 })
  const whole = await readFileDiff(git, sh(root, 'rev-parse', 'HEAD'), 'f1.txt', undefined, true)
  assert.equal(whole.hunks.length, 1)
  assert.equal(whole.hunks[0].lines.length, 10)

  sh(root, 'mv', 'f1.txt', 'renamed.txt')
  sh(root, 'commit', '-qm', 'rename')
  const renamed = await readFileDiff(git, sh(root, 'rev-parse', 'HEAD'), 'renamed.txt', 'f1.txt')
  assert.deepEqual([renamed.oldPath, renamed.hunks.length, renamed.binary], ['f1.txt', 0, false])

  writeFileSync(join(root, 'img.bin'), Buffer.from([0, 1, 2, 0, 255]))
  sh(root, 'add', '.')
  sh(root, 'commit', '-qm', 'binary')
  assert.equal((await readFileDiff(git, sh(root, 'rev-parse', 'HEAD'), 'img.bin')).binary, true)
  await assert.rejects(readFileDiff(git, 'HEAD', 'f1.txt'), /Invalid commit/)
})

test('create patch exports the selected commits oldest first, applies cleanly and refuses overwrites', async () => {
  const { root, hashes } = repo(4)
  const git = createGit(root)
  const preview = await createPatch(git, root, [hashes[3], hashes[1]])
  assert.ok(preview.ok && preview.text)
  assert.equal(preview.name, '2-commits.patch')
  const text = preview.text!
  assert.ok(text.indexOf('Subject: [PATCH] c2') < text.indexOf('Subject: [PATCH] c4'))
  assert.ok(!text.includes('Subject: [PATCH] c3'))

  const single = await createPatch(git, root, [hashes[0]])
  assert.equal(single.ok && single.name, 'c1.patch')

  const saved = await createPatch(git, root, [hashes[3]], 'out/last.patch')
  assert.ok(saved.ok && saved.path && existsSync(saved.path))
  sh(root, 'reset', '-q', '--hard', hashes[2])
  sh(root, 'apply', '--check', saved.path!)
  assert.match(readFileSync(saved.path!, 'utf8'), /^From [0-9a-f]{40} /)

  const again = await createPatch(git, root, [hashes[3]], 'out/last.patch')
  assert.deepEqual([again.ok, !again.ok && again.exists], [false, true])
  assert.equal((await createPatch(git, root, [hashes[3]], 'out/last.patch', true)).ok, true)
  await assert.rejects(createPatch(git, root, ['HEAD']), /Invalid commit/)
})
test('diff tab anchors are named after the file and commit, with the folder when names clash', () => {
  const files = [{ status: 'M', path: 'src/ui/index.ts' }, { status: 'A', path: 'src/worker/index.ts' }, { status: 'M', path: 'a:b?.txt' }]
  assert.equal(diffAnchorName(files, 0, '0123456789abcdef'), 'index.ts (ui) @01234567.gtdiff')
  assert.equal(diffAnchorName(files, 2, '0123456789abcdef'), 'a_b_.txt @01234567.gtdiff')
  const dir = mkdtempSync(join(tmpdir(), 'gitlog-ws-'))
  const path = writeDiffAnchor(dir, { root: dir, hash: '0123456789abcdef', files, index: 1, workspaceId: 'ws' })
  assert.equal(path, '.orca-git-tools/index.ts (worker) @01234567.gtdiff')
  assert.deepEqual(JSON.parse(readFileSync(join(dir, path), 'utf8')), { root: dir, hash: '0123456789abcdef', files, index: 1 })
  assert.equal(diffAnchorName(files, 0, '0'.repeat(40), 'api'), 'index.ts (ui) - api, uncommitted.gtdiff')
  assert.throws(() => validDiffRequest({ root: dir, hash: 'zz', files, index: 0 }))
  rmSync(dir, { recursive: true, force: true })
})

test('push sends HEAD, publishes the branch and reports ahead/behind', async () => {
  const { root } = repo(2)
  const remote = mkdtempSync(join(tmpdir(), 'git-log-remote-'))
  dirs.push(remote)
  sh(remote, 'init', '-q', '--bare')
  sh(root, 'remote', 'add', 'origin', remote)
  const git = createGit(root)
  const plan = await checkPush(git)
  assert.ok(plan.ok)
  assert.equal(plan.publish, true)
  assert.equal(plan.commits.length, 2)
  const pushed = await runAction(git, root, { kind: 'push', branch: plan.branch, hash: plan.hash, remote: plan.remote, remoteBranch: plan.remoteBranch, setUpstream: true })
  assert.equal(pushed.ok, true, pushed.message)
  assert.equal(sh(root, `--git-dir=${remote}`, 'rev-parse', 'main'), plan.hash)
  writeFileSync(join(root, 'f3.txt'), '3\n')
  sh(root, 'add', '.')
  sh(root, 'commit', '-q', '-m', 'c3')
  const refs = await readRefs(git)
  assert.deepEqual(refs.status, { upstream: 'origin/main', ahead: 1, behind: 0 })
  const next = await checkPush(git)
  assert.ok(next.ok)
  assert.equal(next.publish, false)
  assert.deepEqual(next.commits.map((c) => c.subject), ['c3'])
  sh(root, 'reset', '-q', '--hard', 'HEAD~2')
  const diverged = await checkPush(git)
  assert.ok(diverged.ok)
  assert.equal(diverged.lost.length, 1)
  const refused = await runAction(git, root, { kind: 'push', branch: 'main', hash: diverged.hash, remote: 'origin', remoteBranch: 'main', setUpstream: false })
  assert.equal(refused.ok, false)
  const forced = await runAction(git, root, { kind: 'push', branch: 'main', hash: diverged.hash, remote: 'origin', remoteBranch: 'main', setUpstream: false, force: true, expect: diverged.remoteHash! })
  assert.equal(forced.ok, true, forced.message)
  assert.equal(sh(root, `--git-dir=${remote}`, 'rev-parse', 'main'), diverged.hash)
})

test('deleting an unmerged branch asks for force; rename and merge work', async () => {
  const { root, hashes } = repo(2)
  const git = createGit(root)
  sh(root, 'checkout', '-q', '-b', 'topic')
  writeFileSync(join(root, 'topic.txt'), 'x\n')
  sh(root, 'add', '.')
  sh(root, 'commit', '-q', '-m', 'topic work')
  sh(root, 'checkout', '-q', 'main')
  assert.equal((await runAction(git, root, { kind: 'renameBranch', name: 'topic', newName: 'feature/topic' })).ok, true)
  const refused = await runAction(git, root, { kind: 'deleteBranch', name: 'feature/topic' })
  assert.equal(refused.ok, false)
  assert.equal(refused.needsForce, true)
  const merged = await runAction(git, root, { kind: 'merge', ref: 'refs/heads/feature/topic' })
  assert.equal(merged.ok, true, merged.message)
  assert.ok(files(root).includes('topic.txt'))
  assert.equal((await runAction(git, root, { kind: 'deleteBranch', name: 'feature/topic' })).ok, true)
  assert.equal((await runAction(git, root, { kind: 'deleteBranch', name: 'main' })).ok, false)
  assert.equal(hashes.length, 2)
})

test('checkout with stash keeps the changes in a stash', async () => {
  const { root, hashes } = repo(2)
  const git = createGit(root)
  sh(root, 'branch', 'other', hashes[0])
  writeFileSync(join(root, 'f2.txt'), 'changed\n')
  const blocked = await runAction(git, root, { kind: 'checkout', target: 'other' })
  assert.equal(blocked.ok, false)
  const done = await runAction(git, root, { kind: 'checkout', target: 'other', stash: true })
  assert.equal(done.ok, true, done.message)
  assert.equal(sh(root, 'rev-parse', '--abbrev-ref', 'HEAD'), 'other')
  assert.match(sh(root, 'stash', 'list'), /before checking out other/)
})

test('selection files span the selected commits, with a diff per file range', async () => {
  const { root, hashes } = repo(3)
  writeFileSync(join(root, 'f1.txt'), '1\nmore\n')
  sh(root, 'add', '.')
  sh(root, 'commit', '-q', '-m', 'c4')
  const c4 = sh(root, 'rev-parse', 'HEAD')
  const git = createGit(root)
  const selection = await readSelectionFiles(git, [c4, hashes[1]])
  assert.deepEqual(selection.map((f) => [f.status, f.path]), [['M', 'f1.txt'], ['A', 'f2.txt']])
  const f1 = selection[0]
  assert.equal(f1.base, hashes[2])
  assert.equal(f1.tip, c4)
  const diff = await readFileDiff(git, c4, 'f1.txt', undefined, false, { base: f1.base!, tip: f1.tip! })
  assert.deepEqual(diff.hunks[0].lines.filter((l) => l.kind === '+').map((l) => l.text), ['more'])
  const root1 = await readSelectionFiles(git, [hashes[0]])
  assert.equal(root1[0].base, '4b825dc642cb6eb9a060e54bf8d69288fbee4904')
})