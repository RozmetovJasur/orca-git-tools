import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'
import type { ActionRequest, Head } from '../shared/protocol.ts'
import { runAction } from './actions.ts'
import { recoverBackups } from './backup.ts'
import { listChanges, parseStatus, readCommitInfo, recover } from './changes.ts'
import { createGit } from './git.ts'
import { cancelJob, startJob, waitJob } from './jobs.ts'
import { readHead, readLogPage, readRefs } from './log.ts'
import { checkPush } from './push.ts'
import { createPatch } from './patch.ts'
import { operationInProgress } from './rebase.ts'
import { listStashes, stashFiles } from './stash.ts'
import { readWorkingDiff } from './workingdiff.ts'

Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Ada', GIT_AUTHOR_EMAIL: 'ada@example.com', GIT_COMMITTER_NAME: 'Ada', GIT_COMMITTER_EMAIL: 'ada@example.com'
})

const made: string[] = []
after(() => made.forEach((dir) => rmSync(dir, { recursive: true, force: true })))
const temp = () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'git-tools-')))
  made.push(dir)
  return dir
}

/** A repository with `files` committed, and short ways to act on it. */
function repo(files: Record<string, string> = { 'a.txt': 'a\n', 'b.txt': 'b\n', 'dir/c.txt': 'c\n' }) {
  const root = temp()
  const git = createGit(root)
  const sh = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).replace(/\n$/, '')
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  const read = (path: string) => readFileSync(join(root, path), 'utf8')
  sh('init', '-q', '-b', 'main')
  for (const [path, text] of Object.entries(files)) write(path, text)
  if (Object.keys(files).length) {
    sh('add', '-A')
    sh('commit', '-qm', 'first')
  }
  const head = () => { try { return sh('rev-parse', '-q', '--verify', 'HEAD') } catch { return null } }
  const act = async (action: ActionRequest, expect?: Head) => runAction(git, root, action, expect ?? (await readHead(git)))
  return {
    root, git, sh, write, read, act, head,
    commit: (paths: string[], more: Partial<Extract<ActionRequest, { kind: 'commit' }>> = {}, expect?: Head) => act({ kind: 'commit', paths, message: 'work', ...more }, expect),
    status: () => sh('status', '--porcelain', '--untracked-files=all'),
    committed: () => sh('show', '--name-status', '--no-renames', '--format=', 'HEAD'),
    list: async () => (await listChanges(git, root)).files,
    hook: (name: string, body: string) => { write(`.git/hooks/${name}`, `#!/bin/sh\n${body}\n`); chmodSync(join(root, '.git/hooks', name), 0o755) },
    clean: () => assert.deepEqual(readdirSync(join(root, '.git')).filter((name) => /^index./.test(name)), [], 'no index files left behind')
  }
}

const ok = (result: { ok: boolean; message: string }) => { assert.equal(result.ok, true, result.message); return result }

test('parses every kind of status line', () => {
  const z = (...lines: string[]) => lines.join('\0') + '\0'
  const h = '0'.repeat(40)
  const one = (xy: string, path: string, sub = 'N...') => `1 ${xy} ${sub} 100644 100644 100644 ${h} ${h} ${path}`
  const files = parseStatus(
    z(one('.M', 'a b.txt'), one('D.', 'gone'), one('D.', 'kept'), '? kept', one('AD', 'never'), one('A.', 'new'), one('.A', 'intent'), one('.T', 'type'),
      `2 R. N... 100644 100644 100644 ${h} ${h} R100 to`, 'from', `2 RD N... 100644 100644 000000 ${h} ${h} R100 to2`, 'from2',
      `u UU N... 100644 100644 100644 100644 ${h} ${h} ${h} both`, '? -dash', '? nested/', one('.M', 'sub', 'S.M.'), one('.M', 'sub2', 'SC..')),
    (path) => path === 'kept'
  )
  assert.deepEqual(files, [
    { path: '-dash', status: '?' }, { path: 'a b.txt', status: 'M' }, { path: 'both', status: 'U' }, { path: 'from2', status: 'D' }, { path: 'gone', status: 'D' },
    { path: 'intent', status: 'A' }, { path: 'kept', status: 'D', keptOnDisk: true }, { path: 'new', status: 'A' }, { path: 'sub2', status: 'M' },
    { path: 'to', oldPath: 'from', status: 'R' }, { path: 'type', status: 'T' }
  ])
})

test('commits only the chosen files and leaves what else is staged staged', async () => {
  const r = repo()
  r.write('a.txt', 'a2\n')
  r.write('b.txt', 'b2\n')
  r.sh('add', 'b.txt')
  r.write('b.txt', 'b3\n')
  r.write('new one.txt', 'n\n')
  r.write('other.txt', 'o\n')
  const result = ok(await r.commit(['a.txt', 'new one.txt']))
  assert.equal(result.message, `Committed 2 files as ${r.head()!.slice(0, 8)}.`)
  assert.equal(r.committed(), 'M\ta.txt\nA\tnew one.txt')
  assert.equal(r.status(), 'MM b.txt\n?? other.txt')
  assert.equal(r.sh('show', ':b.txt'), 'b2')
  r.clean()
})

test('commits deletions, renames, kept files, odd names, links and the executable bit', async () => {
  const r = repo({ 'a.txt': 'a\n', 'old.txt': 'one\ntwo\nthree\n', 'secret.env': 'x\n', 'run.sh': 'r\n' })
  unlinkSync(join(r.root, 'a.txt'))
  r.sh('mv', 'old.txt', 'renamed.txt')
  r.sh('rm', '-q', '--cached', 'secret.env')
  r.write('.gitignore', 'secret.env\n')
  chmodSync(join(r.root, 'run.sh'), 0o755)
  const odd = ['-rf', ':(glob)**', 'q"uote\'s.txt', 'oʻzbek файл.txt', 'new\nline', '*.txt']
  for (const name of odd) r.write(name, name)
  symlinkSync('/etc/hostname', join(r.root, 'link'))
  const files = await r.list()
  assert.equal(files.find((f) => f.path === 'secret.env')!.keptOnDisk, true)
  ok(await r.commit(files.map((f) => f.path)))
  assert.equal(r.status(), '')
  assert.equal(r.read('secret.env'), 'x\n')
  const tree = r.sh('ls-tree', '-r', '-z', '--name-only', 'HEAD').split('\0').filter(Boolean).sort()
  assert.deepEqual(tree, ['.gitignore', 'link', 'renamed.txt', 'run.sh', ...odd].sort())
  assert.match(r.sh('ls-tree', 'HEAD', 'link', 'run.sh'), /^120000 .*\n100755 /)
  r.clean()
})

test('a file that became a folder takes nothing from that folder along', async () => {
  const r = repo()
  unlinkSync(join(r.root, 'a.txt'))
  r.write('.gitignore', 'secret\n')
  r.write('a.txt/secret', 'token')
  r.write('a.txt/plain', 'p')
  ok(await r.commit(['a.txt']))
  assert.equal(r.committed(), 'D\ta.txt')
  assert.equal(r.status(), '?? .gitignore\n?? a.txt/plain')
})

test('the first commit, an amend, and an amend of the message alone', async () => {
  const r = repo({})
  r.write('a.txt', 'a\n')
  r.write('b.txt', 'b\n')
  ok(await r.commit(['a.txt']))
  assert.equal(r.status(), '?? b.txt')
  ok(await r.commit(['b.txt'], { amend: true, message: 'both\n\n# kept line' }))
  assert.equal(r.sh('rev-list', '--count', 'HEAD'), '1')
  assert.equal(r.committed(), 'A\ta.txt\nA\tb.txt')
  assert.equal(r.sh('log', '-1', '--format=%B').trim(), 'both\n\n# kept line')
  r.write('a.txt', 'staged\n')
  r.sh('add', 'a.txt')
  ok(await r.commit([], { amend: true, message: 'reworded' }))
  assert.equal(r.sh('log', '-1', '--format=%s'), 'reworded')
  assert.equal(r.status(), 'M  a.txt', 'a message amend takes no staged file along')
})

test('refuses a stale list, an unlisted path, an empty choice and an empty message', async () => {
  const r = repo()
  const seen = r.head()
  r.write('a.txt', 'a2\n')
  r.sh('commit', '-q', '--allow-empty', '-m', 'elsewhere')
  assert.match((await r.commit(['a.txt'], {}, { branch: 'main', hash: seen })).message, /checked out meanwhile/)
  for (const bad of ['b.txt', '../x', '/etc/passwd', '.git/config']) assert.match((await r.commit([bad])).message, /no changes any more/)
  assert.match((await r.commit([])).message, /at least one file/)
  assert.match((await r.commit(['a.txt'], { message: ' \n' })).message, /commit message/)
  r.write('a.txt', 'a\n')
  r.sh('add', 'a.txt')
  assert.equal(r.status(), '')
})

test('a refusing hook leaves everything as it was and its words are shown', async () => {
  const r = repo()
  r.write('a.txt', 'a2\n')
  r.write('new.txt', 'n\n')
  r.hook('pre-commit', 'echo "lint: salom, дунё"; exit 1')
  const before = r.status()
  const result = await r.commit(['a.txt', 'new.txt'])
  assert.equal(result.ok, false)
  assert.match(result.message, /lint: salom, дунё/)
  assert.equal(r.status(), before)
  r.clean()
  ok(await r.commit(['a.txt'], { noVerify: true }))
})

test('what a hook adds to the commit does not come back as a change', async () => {
  const r = repo()
  r.write('a.txt', 'a2\n')
  r.write('b.txt', 'mine\n')
  r.sh('add', 'b.txt')
  r.hook('pre-commit', 'echo formatted > a.txt; echo v2 > version; echo c2 > dir/c.txt; git add a.txt version dir/c.txt')
  ok(await r.commit(['a.txt']))
  assert.equal(r.committed(), 'M\ta.txt\nM\tdir/c.txt\nA\tversion')
  assert.equal(r.sh('show', 'HEAD:a.txt'), 'formatted')
  assert.equal(r.status(), 'M  b.txt')
})

test('a hook that fails after the commit is a warning, not a failure', async () => {
  const r = repo()
  r.write('a.txt', 'a2\n')
  r.hook('post-commit', 'echo "notify failed" >&2; exit 3')
  const result = ok(await r.commit(['a.txt']))
  assert.equal(r.status(), '')
  assert.ok(result)
})

test('cancelling a commit stops its hook and commits nothing', async () => {
  const r = repo()
  r.write('a.txt', 'a2\n')
  r.hook('pre-commit', 'touch started; sleep 30; touch finished')
  const id = startJob(r.root, (signal) => runAction(r.git, r.root, { kind: 'commit', paths: ['a.txt'], message: 'x' }, { branch: 'main', hash: r.head() }, signal))
  while (!existsSync(join(r.root, 'started'))) await new Promise((done) => setTimeout(done, 20))
  const before = r.head()
  assert.equal(cancelJob(id), true)
  assert.equal((await waitJob(id, 15_000)).state, 'cancelled')
  assert.equal(r.head(), before)
  assert.equal(r.status(), ' M a.txt\n?? started')
  r.clean()
})

test('actions on one repository run one after another', async () => {
  const order: string[] = []
  const step = (name: string, ms: number) => async () => {
    order.push(`${name} starts`)
    await new Promise((done) => setTimeout(done, ms))
    order.push(`${name} ends`)
    return { ok: true, message: name }
  }
  const ids = [startJob('/r', step('a', 60)), startJob('/r', step('b', 1)), startJob('/r', async () => { throw new Error('broken') }), startJob('/r', step('c', 1))]
  const states = await Promise.all(ids.map((id) => waitJob(id, 10_000)))
  assert.deepEqual(order, ['a starts', 'a ends', 'b starts', 'b ends', 'c starts', 'c ends'])
  assert.deepEqual(states.map((s) => s.state), ['done', 'done', 'failed', 'done'])
})

test('a merge is finished only with every change and no conflict', async () => {
  const r = repo()
  r.sh('checkout', '-q', '-b', 'side')
  r.write('a.txt', 'side\n')
  r.write('b.txt', 'side\n')
  r.sh('commit', '-qam', 'side')
  r.sh('checkout', '-q', 'main')
  r.write('a.txt', 'main\n')
  r.sh('commit', '-qam', 'main')
  assert.throws(() => r.sh('merge', '-q', 'side'))
  assert.match((await r.commit(['b.txt'])).message, /unresolved conflicts/)
  r.write('a.txt', 'both\n')
  r.sh('add', 'a.txt')
  assert.equal((await readCommitInfo(r.git)).preparedMessage, "Merge branch 'side'")
  assert.match((await r.commit(['a.txt'])).message, /select b.txt too/)
  ok(await r.commit(['a.txt', 'b.txt']))
  assert.equal(r.sh('rev-list', '--parents', '-n1', 'HEAD').split(' ').length, 3)
  assert.equal(r.status(), '')
})

test('rollback brings HEAD back, and undo brings the work back, staged parts included', async () => {
  const r = repo({ 'a.txt': 'a\n', 'b.txt': 'b\n', 'old.txt': 'one\ntwo\nthree\n', 'gone.txt': 'g\n', 'keep.env': 'k\n' })
  r.write('a.txt', 'staged\n')
  r.sh('add', 'a.txt')
  r.write('a.txt', 'disk\n')
  r.write('added.txt', 'new\n')
  r.sh('add', 'added.txt')
  renameSync(join(r.root, 'old.txt'), join(r.root, 'moved.txt'))
  r.write('moved.txt', 'one\ntwo\nthree\nfour\n')
  r.sh('add', '-A', 'old.txt', 'moved.txt')
  unlinkSync(join(r.root, 'gone.txt'))
  r.sh('rm', '-q', '--cached', 'keep.env')
  r.write('keep.env', 'mine\n')
  r.write('b.txt', 'untouched\n')
  const before = r.status()
  const all = (await r.list()).map((f) => f.path).filter((path) => path !== 'b.txt')
  const result = ok(await r.act({ kind: 'rollback', paths: all })) as { backup?: string }
  assert.equal(r.status(), ' M b.txt\n M keep.env\n?? added.txt')
  assert.deepEqual(['a.txt', 'old.txt', 'gone.txt', 'keep.env', 'added.txt'].map(r.read), ['a\n', 'one\ntwo\nthree\n', 'g\n', 'mine\n', 'new\n'])
  ok(await r.act({ kind: 'restoreBackup', id: result.backup! }))
  assert.equal(r.status(), before)
  assert.equal(r.read('a.txt'), 'disk\n')
  assert.equal(r.sh('show', ':a.txt'), 'staged')
  assert.equal(r.read('moved.txt'), 'one\ntwo\nthree\nfour\n')
})

test('rollback ends a conflict, and undo brings it back', async () => {
  const r = repo()
  r.sh('checkout', '-q', '-b', 'side')
  r.write('a.txt', 'side\n')
  r.sh('commit', '-qam', 'side')
  r.sh('checkout', '-q', 'main')
  r.write('a.txt', 'main\n')
  r.sh('commit', '-qam', 'main')
  assert.throws(() => r.sh('merge', '-q', 'side'))
  const before = r.sh('ls-files', '-s')
  const result = ok(await r.act({ kind: 'rollback', paths: ['a.txt'] })) as { backup?: string }
  assert.equal(r.read('a.txt'), 'main\n')
  assert.equal(r.status(), '')
  ok(await r.act({ kind: 'restoreBackup', id: result.backup! }))
  assert.equal(r.sh('ls-files', '-s'), before)
  assert.match(r.read('a.txt'), /<<<<<<</)
})

test('rollback refuses a folder or a file in the way and touches nothing', async () => {
  const r = repo()
  unlinkSync(join(r.root, 'a.txt'))
  r.write('a.txt/mine', 'precious')
  r.write('b.txt', 'b2\n')
  rmSync(join(r.root, 'dir'), { recursive: true })
  r.write('dir', 'a file now')
  const before = r.status()
  assert.match((await r.act({ kind: 'rollback', paths: ['b.txt', 'a.txt'] })).message, /folder now/)
  assert.match((await r.act({ kind: 'rollback', paths: ['dir/c.txt'] })).message, /in the way/)
  assert.equal(r.status(), before)
  assert.equal(r.read('a.txt/mine'), 'precious')
  assert.equal(r.read('dir'), 'a file now')
})

test('nothing is written through a link', async () => {
  const r = repo()
  const outside = temp()
  writeFileSync(join(outside, 'c.txt'), 'theirs')
  rmSync(join(r.root, 'dir'), { recursive: true })
  symlinkSync(outside, join(r.root, 'dir'))
  assert.match((await r.act({ kind: 'rollback', paths: ['dir/c.txt'] })).message, /in the way/)
  unlinkSync(join(r.root, 'a.txt'))
  symlinkSync(join(outside, 'c.txt'), join(r.root, 'a.txt'))
  const result = ok(await r.act({ kind: 'rollback', paths: ['a.txt'] })) as { backup?: string }
  assert.equal(r.read('a.txt'), 'a\n')
  ok(await r.act({ kind: 'restoreBackup', id: result.backup! }))
  assert.equal(readlinkSync(join(r.root, 'a.txt')), join(outside, 'c.txt'))
  assert.equal(readFileSync(join(outside, 'c.txt'), 'utf8'), 'theirs')
})

test('deletes unversioned files only, and undo refuses to overwrite newer work', async () => {
  const r = repo()
  r.write('x/new.sh', 'n\n')
  chmodSync(join(r.root, 'x/new.sh'), 0o755)
  r.write('a.txt', 'a2\n')
  assert.match((await r.act({ kind: 'deleteUntracked', paths: ['x/new.sh', 'a.txt'] })).message, /use Rollback/)
  const result = ok(await r.act({ kind: 'deleteUntracked', paths: ['x/new.sh'] })) as { backup?: string }
  assert.equal(existsSync(join(r.root, 'x/new.sh')), false)
  r.write('x/new.sh', 'newer\n')
  assert.match((await r.act({ kind: 'restoreBackup', id: result.backup! })).message, /changed since/)
  assert.equal(r.read('x/new.sh'), 'newer\n')
  unlinkSync(join(r.root, 'x/new.sh'))
  ok(await r.act({ kind: 'restoreBackup', id: result.backup! }))
  assert.equal(r.read('x/new.sh'), 'n\n')
  assert.equal(lstatSync(join(r.root, 'x/new.sh')).mode & 0o777, 0o755)
  for (const id of ['../../x', 'x', `${Date.now()}-00000000`]) assert.equal((await r.act({ kind: 'restoreBackup', id })).ok, false)
})

test('stashes chosen files, shows them, applies, pops and drops by identity', async () => {
  const r = repo()
  r.write('a.txt', 'a2\n')
  r.write('b.txt', 'b2\n')
  r.write('new.txt', 'n\n')
  assert.match((await r.act({ kind: 'stash', message: '', includeUntracked: false, paths: ['new.txt'] })).message, /Unversioned/)
  ok(await r.act({ kind: 'stash', message: 'part', includeUntracked: true, paths: ['a.txt', 'new.txt'] }))
  assert.equal(r.status(), ' M b.txt')
  const [part] = await listStashes(r.git)
  assert.equal(part.message, 'On main: part')
  assert.deepEqual((await stashFiles(r.git, part.hash)).map((f) => [f.status, f.path]), [['M', 'a.txt'], ['A', 'new.txt']])
  ok(await r.act({ kind: 'stash', message: 'rest', includeUntracked: false }))
  assert.equal(r.status(), '')
  assert.match((await r.act({ kind: 'stash', message: '', includeUntracked: true })).message, /no changes to stash/)
  ok(await r.act({ kind: 'stashApply', hash: part.hash, drop: true }))
  assert.deepEqual((await listStashes(r.git)).map((s) => s.message), ['On main: rest'])
  assert.equal(r.status(), ' M a.txt\n?? new.txt')
  assert.match((await r.act({ kind: 'stashDrop', hash: part.hash })).message, /no longer there/)
  ok(await r.act({ kind: 'stashDrop', hash: (await listStashes(r.git))[0].hash }))
  assert.deepEqual(await listStashes(r.git), [])
})

test('a stash that conflicts is kept', async () => {
  const r = repo()
  r.write('a.txt', 'mine\n')
  ok(await r.act({ kind: 'stash', message: '', includeUntracked: false }))
  r.write('a.txt', 'other\n')
  r.sh('commit', '-qam', 'other')
  const [entry] = await listStashes(r.git)
  const result = await r.act({ kind: 'stashApply', hash: entry.hash, drop: true })
  assert.equal(result.ok, false)
  assert.match(result.message, /conflicts in a.txt.*stash was kept/s)
  assert.equal((await listStashes(r.git)).length, 1)
})

test('pulls by merge and by rebase, aborting a conflict', async () => {
  const origin = temp()
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin])
  const r = repo()
  assert.match((await r.act({ kind: 'pull', mode: 'merge' })).message, /tracks no remote branch/)
  r.sh('remote', 'add', 'origin', origin)
  r.sh('push', '-q', '-u', 'origin', 'main')
  const other = temp()
  const sh = (...args: string[]) => execFileSync('git', args, { cwd: other, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  sh('clone', '-q', origin, '.')
  const push = (file: string, text: string) => { writeFileSync(join(other, file), text); sh('add', '-A'); sh('commit', '-qm', `${file} ${text}`); sh('push', '-q') }
  push('theirs.txt', '1')
  assert.equal(ok(await r.act({ kind: 'pull', mode: 'merge' })).message, 'Pulled 1 commit.')
  assert.equal((await r.act({ kind: 'pull', mode: 'merge' })).message, 'Already up to date.')
  push('theirs.txt', '2')
  r.write('a.txt', 'mine\n')
  r.sh('commit', '-qam', 'mine')
  r.write('b.txt', 'uncommitted\n')
  ok(await r.act({ kind: 'pull', mode: 'rebase' }))
  assert.equal(r.sh('log', '-1', '--format=%s'), 'mine')
  assert.equal(r.read('b.txt'), 'uncommitted\n')
  push('a.txt', 'theirs')
  const before = r.head()
  for (const mode of ['merge', 'rebase'] as const) {
    assert.match((await r.act({ kind: 'pull', mode })).message, /failed and was aborted/)
    assert.equal(r.head(), before)
    assert.equal(r.status(), ' M b.txt')
  }
  // The uncommitted file conflicts with what comes in: git keeps it in a stash, and the user hears of it.
  r.sh('reset', '-q', '--hard', 'origin/main~1')
  push('b.txt', 'theirs')
  r.write('b.txt', 'uncommitted\n')
  const warned = await r.act({ kind: 'pull', mode: 'rebase' })
  assert.equal(warned.ok, true, warned.message)
  assert.match(warned.warning ?? '', /safe in the newest stash/)
  assert.equal((await listStashes(r.git)).length, 1)
})

test('shows uncommitted changes of every kind of file', async () => {
  const r = repo({ 'a.txt': 'a\n', 'old.txt': 'one\ntwo\nthree\n' })
  const lines = async (path: string, oldPath?: string) => (await readWorkingDiff(r.git, r.root, path, oldPath)).hunks.flatMap((h) => h.lines.filter((l) => l.kind !== ' ').map((l) => l.kind + l.text))
  r.write('a.txt', 'A\n')
  r.sh('add', 'a.txt')
  r.write('a.txt', 'AA\n')
  r.write('-new file', 'n\n')
  r.sh('mv', 'old.txt', 'moved.txt')
  r.write('moved.txt', 'one\ntwo\n3\n')
  assert.deepEqual(await lines('a.txt'), ['-a', '+AA'])
  assert.deepEqual(await lines('-new file'), ['+n'])
  assert.deepEqual(await lines('moved.txt', 'old.txt'), ['-three', '+3'])
  unlinkSync(join(r.root, 'a.txt'))
  assert.deepEqual(await lines('a.txt'), ['-a'])
  await assert.rejects(lines('../x'), /Invalid path/)
  const empty = repo({})
  empty.write('a.txt', 'a\n')
  empty.sh('add', 'a.txt')
  assert.equal((await readWorkingDiff(empty.git, empty.root, 'a.txt')).hunks[0].lines[0].text, 'a')
})

test('the stamp follows content, and the list is stable without changes', async () => {
  const r = repo()
  r.write('a.txt', 'a2\n')
  const first = await listChanges(r.git, r.root)
  assert.equal((await listChanges(r.git, r.root)).stamp, first.stamp)
  r.write('a.txt', 'a33\n')
  assert.notEqual((await listChanges(r.git, r.root)).stamp, first.stamp)
})

test('follows one file across a rename, whatever its name looks like', async () => {
  const r = repo({ '[a]*.txt': 'one\ntwo\nthree\n', 'a.txt': 'x\n' })
  r.sh('mv', '[a]*.txt', 'b [c].txt')
  r.sh('commit', '-qm', 'rename')
  r.write('b [c].txt', 'one\ntwo\n3\n')
  r.sh('commit', '-qam', 'edit')
  r.write('a.txt', 'y\n')
  r.sh('commit', '-qam', 'other')
  assert.deepEqual((await readLogPage(r.git, { follow: 'b [c].txt' }, 0, 10)).commits.map((c) => c.subject), ['edit', 'rename', 'first'])
})

test('a linked worktree commits into its own branch', async () => {
  const r = repo()
  const copy = join(temp(), 'copy')
  r.sh('worktree', 'add', '-q', copy, '-b', 'copy')
  writeFileSync(join(copy, 'a.txt'), 'copy\n')
  const git = createGit(copy)
  const result = await runAction(git, copy, { kind: 'commit', paths: ['a.txt'], message: 'in copy' }, { branch: 'copy', hash: r.head() })
  ok(result)
  assert.equal(r.sh('log', '-1', '--format=%s', 'copy'), 'in copy')
  assert.equal(r.sh('log', '-1', '--format=%s', 'main'), 'first')
  assert.equal((await listChanges(git, copy)).files.length, 0)
})

// ---- Found in review: each of these lost, misplaced or hid something once.

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))
const until = async (path: string) => { while (!existsSync(path)) await sleep(10) }

test('a commit made elsewhere meanwhile is neither undone nor swallowed', async () => {
  const r = repo()
  r.sh('config', 'filter.slow.clean', 'touch staging; sleep 1; cat')
  r.write('.git/info/attributes', 'a.txt filter=slow\n')
  for (const amend of [false, true]) {
    r.write('a.txt', `mine ${amend}\n`)
    r.write('b.txt', `theirs ${amend}\n`)
    rmSync(join(r.root, 'staging'), { force: true })
    const before = r.head()
    const ours = r.commit(['a.txt'], { amend })
    await until(join(r.root, 'staging'))
    assert.throws(() => r.sh('commit', '-qm', 'theirs', 'b.txt'), /index\.lock/, 'git is kept out')
    ok(await ours)
    assert.equal(r.sh('rev-parse', amend ? 'HEAD~1' : 'HEAD~1'), amend ? r.sh('rev-parse', `${before}~1`) : before)
    assert.match(r.status(), /^ M b.txt/)
  }
  // Moving the branch needs no lock: that is noticed before committing.
  r.write('a.txt', 'again\n')
  rmSync(join(r.root, 'staging'), { force: true })
  const ours = r.commit(['a.txt'])
  await until(join(r.root, 'staging'))
  r.sh('update-ref', 'HEAD', 'HEAD~1')
  const moved = r.head()
  assert.match((await ours).message, /same moment, so nothing was committed/)
  assert.equal(r.head(), moved)
  r.clean()
})

test('other git commands stay out until a post-commit hook has finished', async () => {
  const r = repo()
  r.write('a.txt', 'mine\n')
  r.write('b.txt', 'theirs\n')
  r.hook('post-commit', 'touch posted; sleep 1')
  const ours = r.commit(['a.txt'])
  await until(join(r.root, 'posted'))
  assert.throws(() => r.sh('add', 'b.txt'), /index\.lock/)
  ok(await ours)
  rmSync(join(r.root, '.git/hooks/post-commit'))
  r.sh('commit', '-qam', 'theirs')
  assert.equal(r.committed(), 'M\tb.txt')
})

test('a commit made by someone else during our hook is not taken for ours', async () => {
  const r = repo()
  r.write('a.txt', 'mine\n')
  r.hook('pre-commit', 'unset GIT_INDEX_FILE; git update-ref HEAD $(git commit-tree -p HEAD -m theirs HEAD^{tree})')
  const result = await r.commit(['a.txt'])
  assert.equal(result.ok, false)
  assert.match(result.message, /Nothing was committed/)
  assert.equal(r.status(), ' M a.txt')
})

test('a lock held by another git command stops the commit before it starts', async () => {
  const r = repo()
  r.write('a.txt', 'mine\n')
  r.write('.git/index.lock', '')
  const before = r.head()
  assert.match((await r.commit(['a.txt'])).message, /Another git command is working/)
  assert.equal(r.head(), before)
  assert.equal(existsSync(join(r.root, '.git/index.lock')), true, "someone else's lock is left alone")
})

test('a file changed in the second it was indexed in, with the same size, is committed', async () => {
  // Git trusts such a file only because of the time of the index, so the copy must keep that time.
  let r: ReturnType<typeof repo>
  do {
    await sleep(1010 - (Date.now() % 1000))
    r = repo()
    r.write('a.txt', 'x\n')
    r.write('b.txt', 'bb\n')
  } while (Math.floor(lstatSync(join(r.root, '.git/index')).mtimeMs / 1000) !== Math.floor(lstatSync(join(r.root, 'a.txt')).mtimeMs / 1000))
  await sleep(1100)
  ok(await r.commit(['a.txt', 'b.txt']))
  assert.equal(r.committed(), 'M\ta.txt\nM\tb.txt')
})

test('the action is refused on another branch at the same commit', async () => {
  const r = repo()
  r.write('a.txt', 'mine\n')
  const seen = { branch: 'main', hash: r.head() }
  r.sh('checkout', '-q', '-b', 'agent')
  for (const action of [{ kind: 'commit', paths: ['a.txt'], message: 'x' }, { kind: 'reset', hash: r.head()!, mode: 'hard' }] as ActionRequest[]) {
    assert.match((await r.act(action, seen)).message, /checked out meanwhile/)
  }
  assert.match((await runAction(r.git, r.root, { kind: 'undo', hash: r.head()! })).message, /Missing the branch/)
  assert.equal(r.read('a.txt'), 'mine\n')
})

test('cherry-pick and revert never end one started elsewhere', async () => {
  for (const verb of ['cherry-pick', 'revert'] as const) {
    const r = repo()
    r.write('a.txt', 'two\n')
    r.sh('commit', '-qam', 'two')
    const two = r.head()!
    r.write('a.txt', 'three\n')
    r.sh('commit', '-qam', 'three')
    assert.throws(() => r.sh(verb, ...(verb === 'revert' ? ['--no-edit'] : []), two))
    r.write('a.txt', 'resolved by hand\n')
    r.sh('add', 'a.txt')
    const result = await r.act({ kind: verb === 'revert' ? 'revert' : 'cherryPick', hashes: [two] })
    assert.match(result.message, /is in progress/)
    assert.equal(r.read('a.txt'), 'resolved by hand\n')
    assert.equal(await operationInProgress(r.git), verb)
  }
})

test('a merge commit in the selection stops a cherry-pick before it starts', async () => {
  const r = repo()
  r.sh('checkout', '-q', '-b', 'side')
  r.write('s1.txt', '1'); r.sh('add', '-A'); r.sh('commit', '-qm', 's1')
  const s1 = r.head()!
  r.sh('checkout', '-q', 'main')
  r.write('m.txt', '1'); r.sh('add', '-A'); r.sh('commit', '-qm', 'm')
  r.sh('merge', '-q', '--no-edit', 'side')
  const merge = r.head()!
  r.sh('checkout', '-q', '-b', 'target', 'HEAD~1')
  assert.match((await r.act({ kind: 'cherryPick', hashes: [s1, merge] })).message, /is a merge commit/)
  assert.equal(await operationInProgress(r.git), null)
  assert.equal(r.sh('log', '-1', '--format=%s'), 'm')
})

test('checkout with stash brings back its own stash only, and only when the checkout failed', async () => {
  const r = repo()
  r.sh('branch', 'other')
  r.write('b.txt', 'old work\n')
  r.sh('stash', 'push', '-m', 'older')
  r.write('a.txt', 'mine\n')
  r.hook('post-checkout', 'echo "hook says no" >&2; exit 1')
  const moved = await r.act({ kind: 'checkout', target: 'other', stash: true })
  assert.equal(moved.ok, true, moved.message)
  assert.match(moved.warning!, /hook says no/)
  assert.equal(r.sh('symbolic-ref', '--short', 'HEAD'), 'other')
  assert.equal(r.status(), '')
  assert.equal((await listStashes(r.git)).length, 2)
  rmSync(join(r.root, '.git/hooks/post-checkout'))
  r.write('a.txt', 'more\n')
  const failed = await r.act({ kind: 'checkout', target: 'nowhere', stash: true })
  assert.match(failed.message, /your changes were restored/)
  assert.equal(r.read('a.txt'), 'more\n')
  assert.deepEqual((await listStashes(r.git)).map((s) => s.message).at(-1), 'On main: older')
  assert.equal((await listStashes(r.git)).length, 2)
})

test('a rollback or deletion that fails half way can be undone, and an undo can be repeated', async () => {
  const r = repo({ 'a.txt': 'a\n', 'z.bin': 'z\n' })
  r.write('.git/info/attributes', 'z.bin filter=broken\n')
  r.write('a.txt', 'mine a\n')
  r.write('z.bin', 'mine z\n')
  r.sh('config', 'filter.broken.smudge', 'false')
  r.sh('config', 'filter.broken.required', 'true')
  const result = await r.act({ kind: 'rollback', paths: ['a.txt', 'z.bin'] })
  assert.equal(result.ok, false)
  assert.ok(result.backup)
  ok(await r.act({ kind: 'restoreBackup', id: result.backup }))
  assert.deepEqual([r.read('a.txt'), r.read('z.bin')], ['mine a\n', 'mine z\n'])
  r.sh('config', '--unset', 'filter.broken.required')
  r.sh('config', '--unset', 'filter.broken.smudge')

  r.write('u1', '1')
  r.write('locked/u2', '2')
  const gone = ok(await r.act({ kind: 'deleteUntracked', paths: ['u1', 'locked/u2'] })) as { backup?: string }
  chmodSync(join(r.root, 'locked'), 0o555)
  assert.equal((await r.act({ kind: 'restoreBackup', id: gone.backup! })).ok, false)
  chmodSync(join(r.root, 'locked'), 0o755)
  ok(await r.act({ kind: 'restoreBackup', id: gone.backup! }))
  assert.deepEqual([r.read('u1'), r.read('locked/u2')], ['1', '2'])
})

test('a planted backup note cannot bring files from elsewhere', async () => {
  const r = repo()
  const id = `${Date.now()}-0123abcd`
  const entry = { path: 'x', index: [], was: 'missing', after: 'missing' }
  for (const before of [{ file: '../../../secret', mode: 0o4755 }, { file: 'f0', mode: 'x' }]) {
    r.write(`.git/orca-git-tools-backup/${id}/backup.json`, JSON.stringify({ done: true, entries: [{ ...entry, before }] }))
    assert.match((await r.act({ kind: 'restoreBackup', id })).message, /damaged/)
  }
  r.write(`.git/orca-git-tools-backup/${id}/backup.json`, JSON.stringify({ done: true, entries: [{ ...entry, path: '../out', before: 'none' }] }))
  assert.match((await r.act({ kind: 'restoreBackup', id })).message, /Invalid path/)
})

test('copies of files are readable for the user alone', async () => {
  const r = repo()
  r.write('.env', 'TOKEN=1\n')
  chmodSync(join(r.root, '.env'), 0o644)
  const { backup } = ok(await r.act({ kind: 'deleteUntracked', paths: ['.env'] })) as { backup?: string }
  const dir = join(r.root, '.git/orca-git-tools-backup', backup!)
  assert.equal(lstatSync(dir).mode & 0o777, 0o700)
  for (const name of readdirSync(dir)) assert.equal(lstatSync(join(dir, name)).mode & 0o777, 0o600)
})

test('rolling back a rename does not touch a new file at the old place', async () => {
  const r = repo()
  r.sh('mv', 'a.txt', 'moved.txt')
  r.write('a.txt', 'brand new\n')
  assert.match((await r.act({ kind: 'rollback', paths: ['moved.txt'] })).message, /there is a new file now/)
  assert.equal(r.read('a.txt'), 'brand new\n')
})

test('a merge does not bring back a file the user deleted', async () => {
  const r = repo()
  r.sh('checkout', '-q', '-b', 'side')
  r.write('new.txt', 'n\n'); r.sh('add', '-A'); r.sh('commit', '-qm', 'side')
  r.sh('checkout', '-q', 'main')
  r.write('b.txt', 'b2\n'); r.sh('commit', '-qam', 'main')
  r.sh('merge', '-q', '--no-commit', '--no-ff', 'side')
  unlinkSync(join(r.root, 'new.txt'))
  const files = await r.list()
  assert.deepEqual(files, [{ path: 'new.txt', status: 'D' }])
  r.hook('pre-commit', 'exit 1')
  const before = r.status()
  assert.equal((await r.commit(['new.txt'])).ok, false)
  assert.equal(r.status(), before, 'a refused merge commit stages nothing')
  ok(await r.commit(['new.txt'], { noVerify: true }))
  assert.equal(r.sh('ls-tree', '--name-only', 'HEAD', 'new.txt'), '')
  assert.equal(r.status(), '')
})

test('stashing chosen files leaves what else is staged out of the stash and in place', async () => {
  const r = repo()
  r.write('a.txt', 'a2\n')
  r.write('b.txt', 'b2\n')
  r.write('fresh.txt', 'f\n')
  r.sh('add', 'b.txt', 'fresh.txt')
  ok(await r.act({ kind: 'stash', message: '', includeUntracked: false, paths: ['a.txt', 'fresh.txt'] }))
  const [entry] = await listStashes(r.git)
  assert.deepEqual((await stashFiles(r.git, entry.hash)).map((f) => f.path), ['a.txt', 'fresh.txt'])
  assert.equal(r.status(), 'M  b.txt')
  ok(await r.act({ kind: 'stashApply', hash: entry.hash, drop: true }))
  assert.equal(r.read('fresh.txt'), 'f\n')
  assert.equal(r.read('b.txt'), 'b2\n')
  r.clean()
})

test('a tag with the name of the branch confuses neither push nor pull', async () => {
  const origin = temp()
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin])
  const r = repo()
  r.sh('tag', 'main')
  r.sh('remote', 'add', 'origin', origin)
  const plan = await checkPush(r.git)
  assert.ok(plan.ok)
  assert.equal(plan.branch, 'main')
  assert.equal(plan.remoteBranch, 'main')
  ok(await r.act({ kind: 'push', branch: 'main', hash: plan.hash, remote: 'origin', remoteBranch: 'main', setUpstream: true }))
  assert.equal((await r.act({ kind: 'pull', mode: 'merge' })).message, 'Already up to date.')
  r.write('a.txt', 'a2\n')
  r.sh('commit', '-qa', '--amend', '-m', 'rewritten')
  assert.match((await r.act({ kind: 'push', branch: 'main', hash: r.head()!, remote: 'origin', remoteBranch: 'main', setUpstream: false, force: true })).message, /needs the remote commit/)
})

test('pull by rebase leaves out commits the remote took back', async () => {
  const origin = temp()
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin])
  const r = repo()
  r.write('a.txt', 'bad\n'); r.sh('commit', '-qam', 'upstream old')
  r.sh('remote', 'add', 'origin', origin)
  r.sh('push', '-q', '-u', 'origin', 'main')
  const other = temp()
  const sh = (...args: string[]) => execFileSync('git', args, { cwd: other, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  sh('clone', '-q', origin, '.')
  sh('reset', '-q', '--hard', 'HEAD~1')
  writeFileSync(join(other, 'n.txt'), 'n'); sh('add', '-A'); sh('commit', '-qm', 'upstream new'); sh('push', '-qf')
  r.write('b.txt', 'mine\n'); r.sh('commit', '-qam', 'mine')
  ok(await r.act({ kind: 'pull', mode: 'rebase' }))
  assert.equal(r.sh('log', '--format=%s'), 'mine\nupstream new\nfirst')
})

test('a new message goes to its own commit even when that one becomes empty', async () => {
  const r = repo()
  r.write('x', 'x'); r.sh('add', '-A'); r.sh('commit', '-qm', 'adds x')
  const adds = r.head()!
  r.sh('rm', '-q', 'x'); r.sh('commit', '-qm', 'removes x')
  const removes = r.head()!
  ok(await r.act({ kind: 'rebase', plan: [{ hash: adds, action: 'drop' }, { hash: removes, action: 'reword', message: '#12 new words\n\n# kept' }] }))
  assert.equal(r.sh('log', '--format=%s'), '#12 new words\nfirst')
  assert.match(r.sh('log', '-1', '--format=%B'), /^# kept$/m)
  const two = repo()
  two.write('x', 'x'); two.sh('add', '-A'); two.sh('commit', '-qm', 'adds x')
  const a = two.head()!
  two.sh('rm', '-q', 'x'); two.sh('commit', '-qm', 'removes x')
  // git cannot fold commits that cancel each other out: it says so and everything stays as it was.
  const before = two.head()
  assert.match((await two.act({ kind: 'squash', hashes: [a, before!], message: 'nothing in the end' })).message, /was aborted/)
  assert.equal(two.head(), before)
  assert.equal(await operationInProgress(two.git), null)
})

test('a branch is force deleted only at the commit the user saw', async () => {
  const r = repo()
  r.sh('checkout', '-q', '-b', 'topic')
  r.sh('commit', '-q', '--allow-empty', '-m', 'seen')
  const seen = r.head()!
  r.sh('commit', '-q', '--allow-empty', '-m', 'newer')
  r.sh('checkout', '-q', 'main')
  assert.equal((await r.act({ kind: 'deleteBranch', name: 'topic' })).needsForce, true)
  assert.match((await r.act({ kind: 'deleteBranch', name: 'topic', force: true, hash: seen })).message, /new commits/)
  ok(await r.act({ kind: 'deleteBranch', name: 'topic', force: true, hash: r.sh('rev-parse', 'topic') }))
})

test('patches are saved inside the repository only, never through a link', async () => {
  const r = repo()
  const outside = temp()
  const hash = r.head()!
  for (const path of ['/tmp/x.patch', '../x.patch', 'a/../../x.patch', '.git/hooks/pre-commit', './.git/config', 'pkg/.git/config', 'pkg/.GIT/config']) assert.equal((await createPatch(r.git, r.root, [hash], path, true)).ok, false, path)
  writeFileSync(join(outside, 'target'), 'theirs')
  symlinkSync(join(outside, 'target'), join(r.root, 'x.patch'))
  assert.equal((await createPatch(r.git, r.root, [hash], 'x.patch', true)).ok, false)
  assert.equal(readFileSync(join(outside, 'target'), 'utf8'), 'theirs')
  assert.equal((await createPatch(r.git, r.root, [hash], 'out/x.patch')).ok, true)
})

test('a hook that ignores being cancelled does not live on', async () => {
  const r = repo()
  r.write('a.txt', 'a2\n')
  r.hook('pre-commit', `trap '' TERM; echo $$ > pid; touch started; while :; do sleep 0.1; done`)
  const id = startJob(r.root, (signal) => runAction(r.git, r.root, { kind: 'commit', paths: ['a.txt'], message: 'x' }, { branch: 'main', hash: r.head() }, signal))
  await until(join(r.root, 'started'))
  cancelJob(id)
  assert.equal((await waitJob(id, 15_000)).state, 'cancelled')
  const pid = Number(r.read('pid'))
  for (let i = 0; i < 50; i++) { try { process.kill(pid, 0) } catch { break } await sleep(20) }
  assert.throws(() => process.kill(pid, 0), /ESRCH/)
})

test('a new branch without commits still shows the log of the others', async () => {
  const r = repo()
  r.sh('checkout', '-q', '--orphan', 'fresh')
  assert.deepEqual((await readLogPage(r.git, {}, 0, 10)).commits.map((c) => c.subject), ['first'])
})

test('long lists are shortened to what a page can take', async () => {
  const r = repo()
  const hash = r.head()!
  execFileSync('git', ['update-ref', '--stdin'], { cwd: r.root, input: Array.from({ length: 8000 }, (_, i) => `create refs/remotes/origin/${'long-name-'.repeat(8)}${i} ${hash}\n`).join('') })
  const refs = await readRefs(r.git)
  assert.ok(Buffer.byteLength(JSON.stringify(refs)) < 1024 * 1024)
  assert.equal(refs.locals.length, 1)
  assert.equal(refs.remotes.length + refs.moreRefs!, 8000)
})

test('a file that became a link shows both sides', async () => {
  const r = repo()
  unlinkSync(join(r.root, 'a.txt'))
  symlinkSync('b.txt', join(r.root, 'a.txt'))
  const diff = await readWorkingDiff(r.git, r.root, 'a.txt')
  assert.deepEqual(diff.hunks.flatMap((h) => h.lines.map((l) => l.kind + l.text)), ['-a', '+b.txt'])
})

// ---- Second review

test('cancelling lets a hook bring back what it had put aside', async () => {
  const r = repo()
  r.write('a.txt', 'a2\n')
  r.write('b.txt', 'hours of work\n')
  // Like the pre-commit framework: unstaged work is put aside while the checks run.
  r.hook('pre-commit', 'cp b.txt .git/aside; git checkout -- b.txt; trap "sleep 1; cp .git/aside b.txt; exit 1" INT; touch .git/started; sleep 30; cp .git/aside b.txt')
  const id = startJob(r.root, (signal) => runAction(r.git, r.root, { kind: 'commit', paths: ['a.txt'], message: 'x' }, { branch: 'main', hash: r.head() }, signal))
  await until(join(r.root, '.git/started'))
  cancelJob(id)
  assert.equal((await waitJob(id, 15_000)).state, 'cancelled')
  assert.equal(r.read('b.txt'), 'hours of work\n')
  r.clean()
})

test('the commit starts no clean-up of git that could miss staged content', async () => {
  const r = repo()
  // More packs than allowed: the next automatic clean-up runs, and deletes what it finds unused at once.
  for (let i = 0; i < 3; i++) {
    r.sh('commit', '-q', '--allow-empty', '-m', `pack ${i}`)
    r.sh('repack', '-q')
  }
  for (const [key, value] of [['gc.autoPackLimit', '1'], ['gc.autoDetach', 'false'], ['gc.pruneExpire', 'now']]) r.sh('config', key, value)
  r.write('b.txt', 'only staged\n')
  r.sh('add', 'b.txt')
  r.write('b.txt', 'b\n')
  r.write('a.txt', 'a2\n')
  ok(await r.commit(['a.txt']))
  assert.equal(r.sh('show', ':b.txt'), 'only staged')
})

test('stashes a deleted file and a staged rename among the chosen files', async () => {
  const r = repo({ 'a.txt': 'a\n', 'b.txt': 'b\n', 'old.txt': 'one\ntwo\nthree\n' })
  unlinkSync(join(r.root, 'a.txt'))
  r.sh('mv', 'old.txt', 'new.txt')
  r.write('b.txt', 'stays\n')
  r.sh('add', 'b.txt')
  ok(await r.act({ kind: 'stash', message: '', includeUntracked: false, paths: ['a.txt', 'new.txt'] }))
  assert.equal(r.status(), 'M  b.txt')
  assert.deepEqual([r.read('a.txt'), r.read('old.txt')], ['a\n', 'one\ntwo\nthree\n'])
  const stashes = await listStashes(r.git)
  assert.equal(stashes.length, 1)
  ok(await r.act({ kind: 'stashApply', hash: stashes[0].hash, drop: true }))
  assert.equal(existsSync(join(r.root, 'a.txt')), false)
  assert.equal(existsSync(join(r.root, 'old.txt')), false)
  assert.equal(r.read('new.txt'), 'one\ntwo\nthree\n')
})

test('rollback and undo touch no file while another git command holds the index', async () => {
  const r = repo()
  r.write('a.txt', 'mine\n')
  const { backup } = ok(await r.act({ kind: 'rollback', paths: ['a.txt'] })) as { backup?: string }
  r.write('.git/index.lock', '')
  assert.match((await r.act({ kind: 'restoreBackup', id: backup! })).message, /Another git command/)
  assert.equal(r.read('a.txt'), 'a\n')
  r.write('b.txt', 'mine\n')
  assert.match((await r.act({ kind: 'rollback', paths: ['b.txt'] })).message, /Another git command/)
  assert.equal(r.read('b.txt'), 'mine\n')
  rmSync(join(r.root, '.git/index.lock'))
  ok(await r.act({ kind: 'restoreBackup', id: backup! }))
  assert.equal(r.read('a.txt'), 'mine\n')
})

/** Runs a commit of a.txt in a process of its own, ends that with `signal` while `hook` runs, and waits. */
async function dyingWorker(r: ReturnType<typeof repo>, signal: NodeJS.Signals) {
  const code = `
    const { createGit } = await import(${JSON.stringify(join(import.meta.dirname, 'git.ts'))})
    const { runAction } = await import(${JSON.stringify(join(import.meta.dirname, 'actions.ts'))})
    await runAction(createGit(${JSON.stringify(r.root)}), ${JSON.stringify(r.root)}, { kind: 'commit', paths: ['a.txt'], message: 'ours' }, ${JSON.stringify({ branch: 'main', hash: r.head() })})`
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: 'ignore' })
  const ended = new Promise((done) => child.on('exit', done))
  await until(join(r.root, '.git/started'))
  child.kill(signal)
  await ended
}

test('a commit whose worker was killed is finished by the next one', async () => {
  const r = repo()
  r.write('a.txt', 'ours\n')
  r.write('b.txt', 'staged\n')
  r.sh('add', 'b.txt')
  r.hook('pre-commit', 'touch .git/started; sleep 0.5')
  const before = r.head()
  await dyingWorker(r, 'SIGKILL')
  while (r.head() === before) await sleep(20)
  rmSync(join(r.root, '.git/hooks/pre-commit'))
  await recover(r.git)
  assert.equal(r.status(), 'M  b.txt')
  r.sh('commit', '-qm', 'next')
  assert.equal(r.committed(), 'M\tb.txt')
  assert.deepEqual(readdirSync(join(r.root, '.git')).filter((name) => name.includes('orca-git-tools') || name.endsWith('.lock')), [])
})

test('what is left of a commit that never happened is only cleaned up', async () => {
  const r = repo()
  r.write('a.txt', 'ours\n')
  r.hook('pre-commit', 'touch .git/started; sleep 0.5; exit 1')
  const before = r.head()
  await dyingWorker(r, 'SIGKILL')
  while (!(await recover(r.git))) await sleep(20)
  assert.equal(r.head(), before)
  assert.equal(r.status(), ' M a.txt')
  ok(await r.commit(['a.txt'], { noVerify: true }))
  assert.deepEqual(readdirSync(join(r.root, '.git')).filter((name) => name.includes('orca-git-tools') || name.endsWith('.lock')), [])
})

test('files of a rollback whose worker was killed come back by themselves', async () => {
  const r = repo({ 'a.txt': 'a\n', 'b.txt': 'b\n', 'z.txt': 'z\n' })
  r.write('.git/info/attributes', 'b.txt filter=slow\n')
  r.sh('config', 'filter.slow.smudge', 'touch .git/started; while [ ! -e .git/go ]; do sleep 0.02; done; cat')
  for (const name of ['a.txt', 'b.txt']) r.write(name, `mine ${name}\n`)
  const code = `
    const { createGit } = await import(${JSON.stringify(join(import.meta.dirname, 'git.ts'))})
    const { rollback } = await import(${JSON.stringify(join(import.meta.dirname, 'backup.ts'))})
    await rollback(createGit(${JSON.stringify(r.root)}), ${JSON.stringify(r.root)}, ['a.txt', 'b.txt'])`
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: 'ignore' })
  const ended = new Promise((done) => child.on('exit', done))
  await until(join(r.root, '.git/started'))
  child.kill('SIGKILL')
  await ended
  r.sh('config', '--unset', 'filter.slow.smudge')
  assert.equal(existsSync(join(r.root, 'b.txt')), false)
  assert.equal(await recoverBackups(r.git, r.root), null, 'git is still writing the files')
  r.write('.git/go', '')
  let told: string[] | null = null
  while (!(told = await recoverBackups(r.git, r.root))) await sleep(20)
  assert.match(told.join(), /interrupted. Restored 2 files/)
  assert.deepEqual([r.read('a.txt'), r.read('b.txt')], ['mine a.txt\n', 'mine b.txt\n'])
  assert.equal(r.status(), ' M a.txt\n M b.txt')
  r.write('a.txt', 'newer\n')
  await recoverBackups(r.git, r.root)
  assert.equal(r.read('a.txt'), 'newer\n', 'only once')
})

test('deleting one name of a file leaves its other name alone', async () => {
  const r = repo()
  const other = join(temp(), 'other')
  writeFileSync(other, 'x')
  chmodSync(other, 0o755)
  linkSync(other, join(r.root, 'new.sh'))
  const { backup } = ok(await r.act({ kind: 'deleteUntracked', paths: ['new.sh'] })) as { backup?: string }
  assert.equal(lstatSync(other).mode & 0o777, 0o755)
  ok(await r.act({ kind: 'restoreBackup', id: backup! }))
  assert.equal(lstatSync(join(r.root, 'new.sh')).mode & 0o777, 0o755)
})

test('nothing is recovered while the git of a dead worker still runs its hook', async () => {
  const r = repo()
  r.write('a.txt', 'ours\n')
  r.hook('pre-commit', 'touch .git/started; while [ ! -e .git/go ]; do sleep 0.02; done')
  const before = r.head()
  await dyingWorker(r, 'SIGKILL')
  assert.equal(await recover(r.git), false)
  assert.match((await r.commit(['a.txt'], { noVerify: true })).message, /Another git command/)
  assert.equal(r.head(), before)
  r.write('.git/go', '')
  while (r.head() === before) await sleep(20)
  while (!(await recover(r.git))) await sleep(20)
  assert.equal(r.committed(), 'M\ta.txt')
  assert.equal(r.status(), '')
  assert.deepEqual(readdirSync(join(r.root, '.git')).filter((name) => name.includes('orca-git-tools') || name.endsWith('.lock')), [])
})

// ---- Third review

test('git does not go on when its lock was removed under it', async () => {
  const r = repo()
  r.write('a.txt', 'a2\n')
  const result = await r.git.run(['commit', '-aqm', 'x'], { onStart: () => { throw new Error('ENOENT') } })
  assert.equal(result.ok, false)
  assert.match(result.stderr, /lock of the repository is gone/)
})

test('a planted note of a commit is ignored, whatever it names', async () => {
  const r = repo()
  const victim = join(temp(), 'bashrc')
  writeFileSync(victim, 'precious\n')
  const index = join(r.root, '.git/index-orca-git-tools-00000000-0000-0000-0000-000000000000')
  const good = { before: r.head(), index, entries: {} }
  for (const bad of [{ before: `--output=${victim}` }, { before: 1 }, { index: victim }, { index: `${index}/../../x` }, { entries: { 'a.txt': { mode: '--x', hash: 'y' } } }, { entries: null }]) {
    copyFileSync(join(r.root, '.git/index'), index)
    r.write('.git/orca-git-tools-commit.json', JSON.stringify({ ...good, ...bad }))
    assert.equal(await recover(r.git), true)
    assert.equal(readFileSync(victim, 'utf8'), 'precious\n')
    assert.equal(existsSync(join(r.root, '.git/orca-git-tools-commit.json')), false)
  }
  for (const text of ['null', '[]', '{', '"x"']) {
    r.write('.git/orca-git-tools-commit.json', text)
    assert.equal(await recover(r.git), true)
  }
  assert.equal(r.status(), '')
})

/** Takes the lock in a process of its own, prints what its file says, and holds it until killed. */
async function holder(root: string) {
  const code = `
    const { createGit } = await import(${JSON.stringify(join(import.meta.dirname, 'git.ts'))})
    const { withIndexLock } = await import(${JSON.stringify(join(import.meta.dirname, 'indexlock.ts'))})
    const { appendFileSync, existsSync } = await import('node:fs')
    await withIndexLock(createGit(${JSON.stringify(root)}), async () => {
      appendFileSync(${JSON.stringify(join(root, '.git/holders'))}, process.pid + '\\n')
      for (;;) await new Promise((done) => setTimeout(done, 1000))
    })`
  return spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: 'ignore' })
}

test('only a lock whose owner is gone for certain is taken over, and by one process only', async () => {
  const r = repo()
  const lock = join(r.root, '.git/index.lock')
  const holders = join(r.root, '.git/holders')
  const first = await holder(r.root)
  await until(holders)
  const text = readFileSync(lock, 'utf8')
  r.write('a.txt', 'mine\n')
  // Alive, though its file looks older than the start of this machine.
  utimesSync(lock, 1, 1)
  assert.equal(await recover(r.git), false)
  assert.match((await r.commit(['a.txt'])).message, /Another git command/)
  first.kill('SIGKILL')
  await new Promise((done) => first.on('exit', done))
  const [name, machine, boot, space, pid, git] = text.trim().split(' ')
  // The same process id means nothing on another machine or in another container.
  for (const other of [[name, '0'.repeat(16), boot, space, pid, git], [name, machine, boot, '0'.repeat(16), pid, git]]) {
    writeFileSync(lock, `${other.join(' ')}\n`)
    assert.equal(await recover(r.git), false)
  }
  for (const gone of [[name, machine, '0'.repeat(16), space, String(process.pid), git], [name, machine, boot, space, pid, git]]) {
    writeFileSync(lock, `${gone.join(' ')}\n`)
    assert.equal(await recover(r.git), true)
    assert.equal(existsSync(lock), false)
  }
  // Several workers find the same old lock at once: one of them gets it.
  for (let round = 0; round < 5; round++) {
    rmSync(holders, { force: true })
    writeFileSync(lock, text)
    const all = await Promise.all(Array.from({ length: 6 }, () => holder(r.root)))
    await until(holders)
    await sleep(500)
    assert.equal(readFileSync(holders, 'utf8').trim().split('\n').length, 1)
    for (const child of all) child.kill('SIGKILL')
    await Promise.all(all.map((child) => child.exitCode !== null || child.signalCode !== null || new Promise((done) => child.on('exit', done))))
    assert.equal(await recover(r.git), true)
  }
})

test('an interrupted rollback brings back what it can and names the rest', async () => {
  const r = repo()
  const id = `${Date.now()}-0123abcd`
  const dir = `.git/orca-git-tools-backup/${id}`
  r.write(`${dir}/f0`, 'mine a\n')
  r.write(`${dir}/f1`, 'mine b\n')
  const entry = { index: [], was: '', after: '' }
  r.write(`${dir}/backup.json`, JSON.stringify({ done: false, entries: [{ ...entry, path: 'a.txt', before: { file: 'f0', mode: 0o644 } }, { ...entry, path: 'b.txt', before: { file: 'f1', mode: 0o644 } }] }))
  unlinkSync(join(r.root, 'b.txt'))
  r.write('a.txt', 'newer\n')
  const told = await recoverBackups(r.git, r.root)
  assert.match(told!.join(), /Restored 1 file. a.txt changed since/)
  assert.deepEqual([r.read('a.txt'), r.read('b.txt')], ['newer\n', 'mine b\n'])
  assert.deepEqual(await recoverBackups(r.git, r.root), [], 'told once')
  assert.equal(r.read(`${dir}/f0`), 'mine a\n', 'the older version is kept')
})
