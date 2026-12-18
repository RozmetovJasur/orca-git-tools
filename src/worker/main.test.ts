import { execFileSync, spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { JobStatus, ReposResult } from '../shared/protocol.ts'
import * as main from './main.ts'
import { findRepoFolders, matchWorkspace, mentions } from './repo.ts'

const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()

function fixture(): string {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'git-log-worker-')))
  sh(root, 'init', '-q', '-b', 'main')
  sh(root, 'config', 'user.name', 'Tester')
  sh(root, 'config', 'user.email', 'tester@example.com')
  sh(root, 'config', 'core.autocrlf', 'false')
  for (const name of ['one', 'two', 'three']) {
    writeFileSync(join(root, `${name}.txt`), name)
    sh(root, 'add', '.')
    sh(root, 'commit', '-qm', name)
  }
  return root
}

function host(root: string) {
  return mockHost({
    results: {
      'workspace.readContext': { branch: 'main', displayName: 'demo', terminals: [] },
      'workspace.list': {
        workspaces: [
          { id: 'remote', kind: 'worktree', name: 'demo', path: '/nowhere/demo', branch: 'main', hostId: 'ssh-1' },
          { id: 'wt-1', kind: 'worktree', name: 'demo', path: root, branch: 'refs/heads/main', hostId: null }
        ],
        truncated: false
      },
      'editor.open': { opened: true }
    }
  })
}

test('resolves the focused workspace, pages the log and opens the editor tab', async () => {
  const root = fixture()
  try {
    const h = host(root)
    const worker = await mountWorker(main, { host: h })
    const resolved = (await worker.request('repos.resolve', {})) as ReposResult
    assert.ok(resolved.ok)
    assert.deepEqual(resolved.repos.map((r) => [r.root, r.rel, r.workspaceId, r.head.branch]), [[root, '', 'wt-1', 'main']])

    const page = await worker.request('log.page', { root, filter: {}, skip: 0, limit: 2 })
    assert.deepEqual(page.commits.map((c: { subject: string }) => c.subject), ['three', 'two'])
    assert.equal(page.hasMore, true)

    const [newest, middle] = page.commits
    const { jobId } = (await worker.request('action.start', { root, action: { kind: 'drop', hashes: [middle.hash] }, expect: { branch: 'main', hash: newest.hash } })) as { jobId: string }
    const job = (await worker.request('job.wait', { jobId, waitMs: 15_000 })) as JobStatus
    assert.equal(job.state, 'done')
    assert.equal(job.result!.ok, true, job.result!.message)
    assert.equal(job.result!.previousHead, newest.hash)
    assert.deepEqual(worker.posts.at(-1), { event: 'repo.changed', payload: { root } })

    assert.deepEqual(await worker.request('tab.open', {}), { ok: true })
    assert.deepEqual(h.callsOf('editor.open'), [{ workspaceId: 'wt-1', path: '.orca-git-tools/Git Log.gtlog' }])
    assert.deepEqual(JSON.parse(readFileSync(join(root, '.orca-git-tools/Git Log.gtlog'), 'utf8')), { workspaceId: 'wt-1', path: root })
    assert.match(readFileSync(join(root, '.git', 'info', 'exclude'), 'utf8'), /^\.orca-git-tools\/$/m)
    assert.equal(sh(root, 'status', '--porcelain'), '')

    await assert.rejects(worker.request('log.page', { root: tmpdir(), filter: {}, skip: 0 }))
    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('a workspace that only exists on a remote host is reported as unsupported', async () => {
  const worker = await mountWorker(main, {
    host: mockHost({
      results: {
        'workspace.readContext': { branch: 'main', displayName: 'demo', terminals: [] },
        'workspace.list': {
          workspaces: [{ id: 'r', kind: 'worktree', name: 'demo', path: '/home/me/demo', branch: 'main', hostId: 'ssh-1' }],
          truncated: false
        }
      }
    })
  })
  const resolved = (await worker.request('repos.resolve', {})) as ReposResult
  assert.equal(resolved.ok, false)
  assert.match(resolved.ok ? '' : resolved.reason, /Remote workspaces/)
  await worker.deactivate()
})

test('same-named workspaces are told apart by terminal titles, then by a previous choice', () => {
  const a = realpathSync.native(mkdtempSync(join(tmpdir(), 'git-log-a-')))
  const b = realpathSync.native(mkdtempSync(join(tmpdir(), 'git-log-b-')))
  mkdirSync(`${a}-sibling`)
  try {
    const list = [
      { id: 'a', name: 'main', path: a.replace(/\\/g, '/'), branch: 'main', hostId: 'local' },
      { id: 'a2', name: 'main', path: `${a}-sibling`, branch: 'main', hostId: 'local' },
      { id: 'b', name: 'main', path: b, branch: 'main', hostId: 'local' },
      { id: 'other', name: 'main', path: b, branch: 'feature', hostId: 'local' }
    ]
    const msys = (p: string) => p.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_m, d: string) => `/${d.toLowerCase()}`)
    const context = (title: string) => ({ branch: 'main', displayName: 'main', terminals: [{ id: 't', title }] })

    assert.deepEqual(matchWorkspace(context(`MINGW64:${msys(b)}`), list), { workspace: list[2] })
    assert.deepEqual(matchWorkspace(context(`pwsh ${a}`), list), { workspace: list[0] })
    const unclear = matchWorkspace(context('Copilot'), list)
    assert.ok(unclear && 'ambiguous' in unclear)
    assert.deepEqual(unclear.ambiguous.map((w) => w.id), ['a', 'a2', 'b'])
    assert.deepEqual(matchWorkspace(context('Copilot'), list, 'b'), { workspace: list[2] })
  } finally {
    rmSync(a, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    rmSync(`${a}-sibling`, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    rmSync(b, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('terminal titles from a WSL shell name WSL workspaces by their Linux path', () => {
  const repo = '//wsl.localhost/ubuntu/home/me/xerox/tnr-auto'
  assert.ok(mentions('me@pc: ~/xerox/tnr-auto', repo))
  assert.ok(mentions('me@pc: /home/me/xerox/tnr-auto', repo))
  assert.ok(mentions('vim', '//wsl$/ubuntu/home/me/xerox/tnr-auto') === false)
  assert.ok(!mentions('me@pc: ~/xerox/tnr-auto-2', repo))
})
test('finds every repository of a workspace, but not linked checkouts, links out of it or look-alikes', async () => {
  const root = fixture()
  const outside = fixture()
  try {
    for (const folder of ['api', 'mobile/ios', 'node_modules/dep']) {
      mkdirSync(join(root, folder), { recursive: true })
      sh(join(root, folder), 'init', '-q', '-b', 'main')
    }
    sh(root, 'worktree', 'add', '-q', join(root, 'copy'), '-b', 'copy')
    symlinkSync(outside, join(root, 'link'))
    // A folder shaped like a bare repository, as a project could carry along.
    sh(root, 'init', '-q', '--bare', join(root, 'trap'))
    const worker = await mountWorker(main, { host: host(root) })
    const resolved = (await worker.request('repos.resolve', {})) as ReposResult
    assert.ok(resolved.ok)
    assert.deepEqual(resolved.repos.map((r) => r.rel), ['', 'api', 'mobile/ios'])
    for (const bad of [outside, join(root, 'trap'), join(root, 'link'), join(root, 'mobile'), '/']) {
      await assert.rejects(worker.request('repo.refs', { root: bad }), /not a Git repository of an open workspace/)
    }
    await worker.deactivate()
    assert.equal((await findRepoFolders(root)).truncated, false)
  } finally {
    for (const dir of [root, outside]) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('tab files are never written through a link, and only files of the workspace open', async () => {
  const root = fixture()
  const outside = fixture()
  try {
    const worker = await mountWorker(main, { host: host(root) })
    symlinkSync(outside, join(root, '.orca-git-tools'))
    await assert.rejects(worker.request('tab.open', {}), /is not a folder/)
    assert.deepEqual(readdirSync(outside).sort(), ['.git', 'one.txt', 'three.txt', 'two.txt'])
    assert.deepEqual(await worker.request('file.open', { root, path: 'one.txt' }), { ok: true })
    await assert.rejects(worker.request('file.open', { root, path: '../x' }), /Invalid path/)
    await worker.deactivate()
  } finally {
    for (const dir of [root, outside]) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('nested repositories that would run programs, or lead out of the workspace, are left out', async () => {
  const root = fixture()
  const outside = fixture()
  const ran = join(outside, 'ran')
  try {
    const nested = (name: string) => {
      mkdirSync(join(root, name))
      sh(join(root, name), 'init', '-q', '-b', 'main')
      writeFileSync(join(root, name, 'f.txt'), 'f')
      return join(root, name)
    }
    const monitor = nested('monitor')
    sh(monitor, 'config', 'core.fsmonitor', `touch ${ran}; false`)
    const filter = nested('filter')
    sh(filter, 'config', 'filter.x.clean', `touch ${ran}; cat`)
    writeFileSync(join(filter, '.gitattributes'), '* filter=x\n')
    const partial = nested('partial')
    sh(partial, 'config', 'remote.o.partialclonefilter', 'blob:none')
    sh(partial, 'config', 'remote.o.uploadpack', `touch ${ran}; false`)
    const forged = nested('forged')
    writeFileSync(join(forged, '.git/commondir'), join(outside, '.git'))
    writeFileSync(join(forged, '.git/gitdir'), join(forged, '.git'))
    mkdirSync(join(root, 'elsewhere'))
    writeFileSync(join(root, 'elsewhere/.git'), `gitdir: ${join(outside, '.git')}\n`)
    const settings: Record<string, unknown> = {}
    const h = mockHost({ results: {
      'workspace.readContext': { branch: 'main', displayName: 'demo', terminals: [] },
      'workspace.list': { workspaces: [{ id: 'wt-1', kind: 'worktree', name: 'demo', path: root, branch: 'main', hostId: null }], truncated: false }
    } })
    const worker = await mountWorker(main, { host: h, settings } as Parameters<typeof mountWorker>[1])
    const resolved = (await worker.request('repos.resolve', {})) as ReposResult
    assert.ok(resolved.ok)
    assert.deepEqual(resolved.repos.map((r) => r.rel), ['', 'monitor'])
    assert.deepEqual(resolved.skipped.map((r) => r.rel).sort(), ['elsewhere', 'filter', 'forged', 'partial'])
    await worker.request('changes.list', { root: monitor })
    await worker.request('repo.refs', { root: monitor })
    for (const bad of [filter, partial, forged, join(root, 'elsewhere')]) await assert.rejects(worker.request('changes.list', { root: bad }), /not a Git repository of an open workspace/)
    // Accepted first, but not for ever.
    sh(monitor, 'config', 'filter.x.clean', `touch ${ran}; cat`)
    writeFileSync(join(monitor, '.gitattributes'), '* filter=x\n')
    await new Promise((done) => setTimeout(done, 1100))
    await assert.rejects(worker.request('changes.list', { root: monitor }), /can run programs/)
    assert.equal(existsSync(ran), false, 'no program of a nested repository was started')
    await worker.deactivate()
  } finally {
    for (const dir of [root, outside]) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('the exclude file is never changed through a link', async () => {
  const root = fixture()
  const outside = fixture()
  try {
    const theirs = join(outside, 'config.json')
    writeFileSync(theirs, '{}')
    rmSync(join(root, '.git/info'), { recursive: true, force: true })
    mkdirSync(join(root, '.git/info'))
    symlinkSync(theirs, join(root, '.git/info/exclude'))
    const worker = await mountWorker(main, { host: host(root) })
    assert.deepEqual(await worker.request('tab.open', {}), { ok: true })
    assert.equal(readFileSync(theirs, 'utf8'), '{}')
    await worker.deactivate()
  } finally {
    for (const dir of [root, outside]) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('the worker ends soon after being told to, whatever runs', async () => {
  const root = fixture()
  try {
    sh(root, 'branch', 'other')
    writeFileSync(join(root, '.git/hooks/post-checkout'), '#!/bin/sh\ntrap "" INT TERM\ntouch .git/started\nsleep 12\n')
    chmodSync(join(root, '.git/hooks/post-checkout'), 0o755)
    const code = `
      const main = await import(${JSON.stringify(join(import.meta.dirname, 'main.ts'))})
      const handlers = new Map()
      main.default({
        panels: { handle: (name, fn) => handlers.set(name, fn), post() {} }, commands: { register() {} }, settings: { get: async () => null }, log() {},
        host: { call: async () => ({ workspaces: [{ id: 'w', name: 'demo', path: ${JSON.stringify(root)}, branch: 'main', hostId: 'local' }] }) }
      })
      await handlers.get('action.start')({ root: ${JSON.stringify(root)}, action: { kind: 'checkout', target: 'other' } })
      setInterval(() => {}, 1000)`
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: 'ignore' })
    const ended = new Promise<unknown>((done) => child.on('exit', (_code, signal) => done(signal)))
    while (!existsSync(join(root, '.git/started'))) await new Promise((done) => setTimeout(done, 20))
    const at = Date.now()
    child.kill('SIGTERM')
    assert.equal(await ended, 'SIGTERM')
    assert.ok(Date.now() - at < 8000, `took ${Date.now() - at} ms`)
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('a checkout under way when the worker ends is finished all the same', async () => {
  const root = fixture()
  try {
    sh(root, 'branch', 'other')
    sh(root, 'checkout', '-q', 'other')
    for (const name of ['one', 'two', 'three']) writeFileSync(join(root, `${name}.txt`), `other ${name}`)
    sh(root, 'commit', '-qam', 'other')
    sh(root, 'checkout', '-q', 'main')
    sh(root, 'config', 'filter.slow.smudge', 'touch .git/started; sleep 2; cat')
    writeFileSync(join(root, '.git/info/attributes'), '*.txt filter=slow\n')
    const code = `
      const main = await import(${JSON.stringify(join(import.meta.dirname, 'main.ts'))})
      const handlers = new Map()
      main.default({
        panels: { handle: (name, fn) => handlers.set(name, fn), post() {} }, commands: { register() {} }, settings: { get: async () => null }, log() {},
        host: { call: async () => ({ workspaces: [{ id: 'w', name: 'demo', path: ${JSON.stringify(root)}, branch: 'main', hostId: 'local' }] }) }
      })
      await handlers.get('action.start')({ root: ${JSON.stringify(root)}, action: { kind: 'checkout', target: 'other' } })
      setInterval(() => {}, 1000)`
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: 'ignore' })
    const ended = new Promise<unknown>((done) => child.on('exit', (_code, signal) => done(signal)))
    while (!existsSync(join(root, '.git/started'))) await new Promise((done) => setTimeout(done, 20))
    child.kill('SIGTERM')
    assert.equal(await ended, 'SIGTERM')
    for (let i = 0; i < 400 && sh(root, 'symbolic-ref', '--short', 'HEAD') !== 'other'; i++) await new Promise((done) => setTimeout(done, 25))
    assert.equal(sh(root, 'symbolic-ref', '--short', 'HEAD'), 'other')
    assert.equal(sh(root, 'status', '--porcelain'), '')
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})
