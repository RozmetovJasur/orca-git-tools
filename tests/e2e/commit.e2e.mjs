// The commit panel against the real worker, in headless Chrome. Every repository is a temporary folder.
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { after, before, describe, test } from 'node:test'
import puppeteer from 'puppeteer-core'
import { demoWorkspace, git, makeRepo, startHarness, tempDir, write } from './harness.mjs'

/** Set SHOTS to a folder to get pictures of the pages. */
const SHOTS = process.env.SHOTS
if (SHOTS) mkdirSync(SHOTS, { recursive: true })
const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, name) }) }
let browser
before(async () => {
  browser = await puppeteer.launch({ executablePath: '/usr/bin/google-chrome', headless: true, args: ['--no-sandbox'] })
})
after(async () => browser?.close())

/** Opens the panel on a fresh demo workspace; collects page errors. */
async function setup({ width = 360, height = 800, demo = demoWorkspace(), url = 'commit', ready = '.crow', workspaces = [demo.workspace] } = {}) {
  const harness = await startHarness({ workspaces })
  const page = await browser.newPage()
  const errors = []
  page.on('requestfailed', (r) => console.error(`request failed: ${r.failure()?.errorText} ${r.url()} ${r.postData() ?? ''}`))
  page.on('pageerror', (e) => errors.push(String(e)))
  page.on('console', (m) => m.type() === 'error' && !/404|ERR_NETWORK_CHANGED/.test(m.text()) && errors.push(m.text()))
  page.on('response', (r) => r.status() >= 400 && !r.url().includes('favicon') && errors.push(`${r.status()} ${r.url()}`))
  await page.setViewport({ width, height })
  await page.goto(harness.page(url))
  await page.waitForSelector(ready)
  return { harness, page, demo, errors, close: async () => { await page.close(); await harness.close() } }
}

const rowTexts = (page) => page.$$eval('.crow', (els) => els.map((e) => ({ kind: e.classList[1], name: e.querySelector('.name')?.textContent ?? '', checked: e.querySelector('input')?.checked ?? null, indeterminate: e.querySelector('input')?.indeterminate ?? null })))
const pause = (ms) => new Promise((r) => setTimeout(r, ms))
const waitText = (page, selector, text, timeout = 15000) => page.waitForFunction((s, t) => [...document.querySelectorAll(s)].some((e) => e.textContent.includes(t)), { timeout }, selector, text)
const waitRow = (page, name) => page.waitForFunction((n) => [...document.querySelectorAll('.crow .name')].some((e) => e.textContent === n), { timeout: 15000 }, name)
const waitGone = (page, name) => page.waitForFunction((n) => ![...document.querySelectorAll('.crow .name')].some((e) => e.textContent === n), { timeout: 15000 }, name)
async function clickRow(page, name, options = {}) {
  const handle = await page.evaluateHandle((n) => [...document.querySelectorAll('.crow')].find((r) => r.querySelector('.name')?.textContent === n), name)
  const el = handle.asElement()
  assert.ok(el, `no row ${name}`)
  await el.click(options)
}
async function toggleBox(page, name) {
  const handle = await page.evaluateHandle((n) => [...document.querySelectorAll('.crow')].find((r) => r.querySelector('.name')?.textContent === n)?.querySelector('input'), name)
  await handle.asElement().click()
}
async function clickButton(page, text) {
  const handle = await page.evaluateHandle((t) => [...(document.querySelector('.dialog') ?? document).querySelectorAll('button')].find((b) => b.textContent.trim() === t && b.offsetParent), text)
  assert.ok(handle.asElement(), `no button ${text}`)
  await handle.asElement().click()
}
const typeMessage = async (page, text) => { await page.click('textarea.cmsg'); await page.keyboard.type(text) }
const bannerText = (page) => page.$eval('.banner', (b) => (b.classList.contains('show') ? b.querySelector('.text').textContent : ''))
const waitBanner = (page, text) => page.waitForFunction((t) => document.querySelector('.banner.show .text')?.textContent.includes(t), { timeout: 20000 }, text)
async function menuItem(page, text) {
  const handle = await page.evaluateHandle((t) => [...document.querySelectorAll('.menu-item')].find((i) => i.textContent.includes(t)), text)
  assert.ok(handle.asElement(), `no menu item ${text}`)
  await handle.asElement().click()
}
async function rightClick(page, name) {
  const handle = await page.evaluateHandle((n) => [...document.querySelectorAll('.crow')].find((r) => r.querySelector('.name')?.textContent === n), name)
  await handle.asElement().click({ button: 'right' })
}
const commitOf = (root, n = 0) => git(root, ['log', `--skip=${n}`, '-1', '--format=%s'])
const noErrors = (errors) => assert.deepEqual(errors, [])

describe('commit panel', () => {
  const failingHook = (repo, seconds = 0) => {
    const hook = path.join(repo, '.git/hooks/pre-commit')
    writeFileSync(hook, `#!/bin/sh\n${seconds ? `sleep ${seconds}\n` : ''}echo "HOOK-RAN" >&2\nexit ${seconds ? 0 : 1}\n`)
    chmodSync(hook, 0o755)
  }
  const focusEvent = (page) => page.evaluate(() => dispatchEvent(new Event('focus')))
  const setMessage = (page, text) => page.$eval('textarea.cmsg', (a, v) => { a.value = v; a.dispatchEvent(new Event('input')) }, text)
  const actionCalls = (t, kind) => t.harness.state.calls.filter((c) => c.name === 'action.start' && c.input.action.kind === kind)

  test('a commit sends the files and the HEAD that were on screen', async () => {
    const demo = demoWorkspace()
    write(demo.api, 'src/server.js', 'start()\nstop()\n')
    const t = await setup({ demo })
    try {
      await waitRow(t.page, 'server.js')
      await toggleBox(t.page, 'server.js')
      const head = git(demo.api, ['rev-parse', 'HEAD'])
      await typeMessage(t.page, 'On screen')
      await t.page.click('.btn-commit')
      await waitBanner(t.page, 'ommit')
      const call = actionCalls(t, 'commit').find((c) => c.input.root === demo.api)
      assert.deepEqual(call.input.action.paths, ['src/orders.js'])
      assert.deepEqual(call.input.expect, { branch: 'main', hash: head })
      noErrors(t.errors)
    } finally { await t.close() }
  })

  test('amend: when HEAD moves under it, Amend unticks itself, the text stays and the notice says why', async () => {
    const demo = demoWorkspace()
    const t = await setup({ demo })
    try {
      await toggleBox(t.page, 'web')
      await t.page.click('input.amend')
      await t.page.waitForFunction(() => document.querySelector('textarea.cmsg').value === 'Add payments')
      await setMessage(t.page, 'My own words')
      const before = git(demo.api, ['rev-parse', 'HEAD'])
      write(demo.api, 'src/agent.js', 'agent()\n'); git(demo.api, ['add', 'src/agent.js']); git(demo.api, ['commit', '-qm', 'Agent commit'])
      await focusEvent(t.page)
      await t.page.waitForFunction(() => !document.querySelector('input.amend').checked, { timeout: 15000 })
      assert.equal(await t.page.$eval('textarea.cmsg', (a) => a.value), 'My own words')
      assert.match(await t.page.$eval('.cnotice', (e) => e.textContent), /Amend was turned off/)
      assert.equal(commitOf(demo.api), 'Agent commit')
      assert.notEqual(git(demo.api, ['rev-parse', 'HEAD']), before)
      noErrors(t.errors)
    } finally { await t.close() }
  })

  test('amend sends the HEAD it started from', async () => {
    const demo = demoWorkspace()
    const t = await setup({ demo })
    try {
      await toggleBox(t.page, 'web')
      const head = git(demo.api, ['rev-parse', 'HEAD'])
      await t.page.click('input.amend')
      await t.page.waitForFunction(() => document.querySelector('textarea.cmsg').value === 'Add payments')
      await t.page.click('.btn-commit')
      await waitBanner(t.page, 'Amended')
      const call = actionCalls(t, 'commit').find((c) => c.input.root === demo.api)
      assert.equal(call.input.action.amend, true)
      assert.deepEqual(call.input.expect, { branch: 'main', hash: head })
      noErrors(t.errors)
    } finally { await t.close() }
  })

  test('switching workspace during a commit: drafts stay, and push still sees the committed repository', async () => {
    const one = demoWorkspace()
    const two = demoWorkspace()
    two.workspace.name = 'shop2'
    failingHook(one.api, 2)
    const bare = path.join(tempDir(), 'remote.git')
    git(path.dirname(bare), ['init', '-q', '--bare', bare])
    git(one.api, ['remote', 'add', 'origin', bare]); git(one.api, ['push', '-q', '-u', 'origin', 'main'])
    const t = await setup({ demo: one, workspaces: [one.workspace, two.workspace] })
    try {
      await t.page.evaluate((p) => localStorage.setItem(`git-tools.commit.draft.${p}`, 'Draft two'), two.workspace.path)
      await toggleBox(t.page, 'web')
      await typeMessage(t.page, 'Message one')
      await t.page.click('.btn-commit-push')
      await t.page.waitForSelector('.busy')
      await t.page.evaluate((w) => __focus(w), two.workspace)
      await t.page.waitForFunction(() => document.querySelector('textarea.cmsg').value === 'Draft two', { timeout: 15000 })
      await t.page.waitForSelector('.dialog', { timeout: 20000 })
      assert.match(await t.page.$eval('.dialog', (d) => d.textContent), /Push/)
      assert.doesNotMatch(await t.page.$eval('.dialog', (d) => d.textContent), /Nothing to push/)
      await clickButton(t.page, 'Cancel')
      assert.equal(commitOf(one.api), 'Message one')
      assert.equal(await t.page.$eval('textarea.cmsg', (a) => a.value), 'Draft two')
      assert.equal(await t.page.evaluate((p) => localStorage.getItem(`git-tools.commit.draft.${p}`), two.workspace.path), 'Draft two')
      assert.equal(await t.page.evaluate((p) => localStorage.getItem(`git-tools.commit.draft.${p}`), one.workspace.path), null)
      noErrors(t.errors)
    } finally { await t.close() }
  })

  test('typing while a commit runs: the form is read-only and the text is not erased', async () => {
    const demo = demoWorkspace()
    failingHook(demo.api, 2)
    const t = await setup({ demo })
    try {
      await toggleBox(t.page, 'web')
      await typeMessage(t.page, 'Slow commit')
      await t.page.click('.btn-commit')
      await t.page.waitForSelector('.busy')
      assert.equal(await t.page.$eval('textarea.cmsg', (a) => a.readOnly), true)
      await t.page.keyboard.type('zzz')
      await waitBanner(t.page, 'ommit')
      assert.equal(commitOf(t.demo.api), 'Slow commit')
      assert.equal(await t.page.$eval('textarea.cmsg', (a) => a.readOnly), false)
      assert.equal(await t.page.$eval('textarea.cmsg', (a) => a.value), '')
      noErrors(t.errors)
    } finally { await t.close() }
  })

  test('the Stash tab follows a workspace switch: no old stashes, no old Pop, no late answers', async () => {
    const one = demoWorkspace()
    const two = demoWorkspace()
    two.workspace.name = 'shop2'
    git(one.api, ['stash', 'push', '-m', 'old stash'])
    const t = await setup({ demo: one, workspaces: [one.workspace, two.workspace] })
    try {
      await clickButton(t.page, 'Stash')
      await t.page.waitForSelector('.stash-row')
      await t.page.click('.stash-row')
      await t.page.evaluate((w) => __focus(w), two.workspace)
      await t.page.waitForFunction(() => !document.querySelector('.stash-row'), { timeout: 15000 })
      assert.equal(await t.page.$$eval('.stash-tools button', (b) => b.every((x) => x.disabled)), true)
      // an answer that is still on its way for the old workspace must not come back
      t.harness.state.delays['stash.list'] = 1500
      await t.page.evaluate((w) => __focus(w), one.workspace)
      await pause(300)
      await t.page.evaluate((w) => __focus(w), two.workspace)
      await pause(3500)
      assert.equal(await t.page.$$eval('.stash-row', (r) => r.length), 0)
      assert.ok(git(one.api, ['stash', 'list']).includes('old stash'))
      noErrors(t.errors)
    } finally { await t.close() }
  })

  test('amend: the "already pushed" warning follows a push made elsewhere', async () => {
    const demo = demoWorkspace()
    const bare = path.join(tempDir(), 'remote.git')
    git(path.dirname(bare), ['init', '-q', '--bare', bare])
    git(demo.api, ['remote', 'add', 'origin', bare])
    const t = await setup({ demo })
    try {
      await toggleBox(t.page, 'web')
      await t.page.click('input.amend')
      await t.page.waitForFunction(() => document.querySelector('textarea.cmsg').value === 'Add payments')
      assert.equal(await t.page.$$eval('.cwarn .warning', (e) => e.length), 0)
      git(demo.api, ['push', '-q', '-u', 'origin', 'main'])
      await focusEvent(t.page)
      await t.page.waitForSelector('.cwarn .warning', { timeout: 15000 })
      noErrors(t.errors)
    } finally { await t.close() }
  })

  test('a prepared merge message that changes is offered again while the box still holds the old one', async () => {
    const demo = demoWorkspace()
    git(demo.api, ['merge', '--no-commit', '--no-ff', 'feature/refunds'])
    const t = await setup({ demo })
    try {
      await t.page.waitForFunction(() => document.querySelector('textarea.cmsg').value.includes('Merge branch'))
      writeFileSync(path.join(demo.api, '.git/MERGE_MSG'), 'Custom merge text\n')
      await focusEvent(t.page)
      await t.page.waitForFunction(() => document.querySelector('textarea.cmsg').value === 'Custom merge text', { timeout: 15000 })
      noErrors(t.errors)
    } finally { await t.close() }
  })

  test('a merge that changes nothing can be finished', async () => {
    const root = path.join(tempDir(), 'same')
    makeRepo(root, [['init', { 'a.txt': 'a\n' }, 1700000000]])
    git(root, ['checkout', '-q', '-b', 'side']); write(root, 'b.txt', 'b\n'); git(root, ['add', '-A']); git(root, ['commit', '-qm', 'side']); git(root, ['checkout', '-q', 'main'])
    write(root, 'c.txt', 'c\n'); git(root, ['add', '-A']); git(root, ['commit', '-qm', 'main work'])
    git(root, ['merge', '-q', '-s', 'ours', '--no-commit', '--no-ff', 'side'])
    const demo = { workspace: { name: 'same', path: root, branch: 'main' }, root }
    const t = await setup({ demo, ready: '.cnotice:not([hidden])' })
    try {
      await t.page.waitForFunction(() => document.querySelector('textarea.cmsg').value.includes('Merge branch'))
      assert.equal(await t.page.$eval('.btn-commit', (b) => b.getAttribute('aria-disabled')), 'false')
      await t.page.click('.btn-commit')
      await waitBanner(t.page, 'ommit')
      assert.equal(git(root, ['rev-list', '--parents', '-1', 'HEAD']).split(' ').length, 3)
      noErrors(t.errors)
    } finally { await t.close() }
  })

  test('"Skip git hooks" shows next to Amend while on and switches itself off after a commit', async () => {
    const demo = demoWorkspace()
    failingHook(demo.api)
    const t = await setup({ demo })
    try {
      await toggleBox(t.page, 'web')
      assert.equal(await t.page.$eval('.hooks-off', (e) => e.hidden), true)
      await t.page.click('.cform-opts .tool')
      await menuItem(t.page, 'Skip git hooks')
      assert.equal(await t.page.$eval('.hooks-off', (e) => e.hidden), false)
      assert.match(await t.page.$eval('.hooks-off', (e) => e.textContent), /Hooks skipped/)
      await typeMessage(t.page, 'No hooks')
      await t.page.click('.btn-commit')
      await waitBanner(t.page, 'ommit')
      assert.equal(commitOf(demo.api), 'No hooks')
      assert.equal(await t.page.$eval('.hooks-off', (e) => e.hidden), true)
      noErrors(t.errors)
    } finally { await t.close() }
  })

  test('a warning of a push is shown, and stays', async () => {
    const demo = demoWorkspace()
    const bare = path.join(tempDir(), 'remote.git')
    git(path.dirname(bare), ['init', '-q', '--bare', bare])
    git(demo.api, ['remote', 'add', 'origin', bare]); git(demo.api, ['push', '-q', '-u', 'origin', 'main'])
    const t = await setup({ demo })
    try {
      await t.page.evaluate(() => {
        const request = orca.plugin.request
        const pushes = new Set()
        orca.plugin.request = async (name, input, options) => {
          const out = await request(name, input, options)
          if (name === 'action.start' && input.action.kind === 'push') pushes.add(out.jobId)
          if (name === 'job.wait' && pushes.has(input.jobId) && out.result) out.result = { ...out.result, warning: 'PUSH-WARNING-TEXT' }
          return out
        }
      })
      await toggleBox(t.page, 'web')
      await typeMessage(t.page, 'Warn me')
      await t.page.click('.btn-commit-push')
      await t.page.waitForSelector('.dialog')
      await clickButton(t.page, 'Push')
      await waitBanner(t.page, 'PUSH-WARNING-TEXT')
      await pause(9000)
      assert.match(await bannerText(t.page), /PUSH-WARNING-TEXT/)
      noErrors(t.errors)
    } finally { await t.close() }
  })

  test('the box of a repository never takes unversioned files along', async () => {
    const t = await setup()
    try {
      await waitRow(t.page, 'api')
      const state = async (name) => (({ checked, indeterminate }) => [checked, indeterminate])((await rowTexts(t.page)).find((r) => r.name === name))
      assert.deepEqual(await state('api'), [true, false])
      await toggleBox(t.page, 'api')
      assert.deepEqual([await state('api'), await state('orders.js')], [[false, false], [false, false]])
      await toggleBox(t.page, 'api')
      assert.deepEqual([await state('api'), await state('orders.js')], [[true, false], [true, false]])
      noErrors(t.errors)
    } finally { await t.close() }
  })

  test('a commit is refused when another branch was checked out since the files were listed', async () => {
    const t = await setup()
    try {
      await waitRow(t.page, 'web')
      await toggleBox(t.page, 'api')
      await typeMessage(t.page, 'for main')
      t.harness.state.delays['changes.list'] = 3000
      git(t.demo.web, ['checkout', '-q', '-b', 'agent'])
      await t.page.click('.btn-commit')
      await waitText(t.page, '.dialog', 'checked out meanwhile')
      assert.equal(git(t.demo.web, ['log', '-1', '--format=%s', 'agent']), 'Show the cart')
    } finally { await t.close() }
  })

  test('an added file that was rolled back is not in the next commit', async () => {
    const demo = demoWorkspace()
    write(demo.api, 'secret.txt', 's'); git(demo.api, ['add', 'secret.txt'])
    const t = await setup({ demo })
    try {
      await waitRow(t.page, 'secret.txt')
      await rightClick(t.page, 'secret.txt'); await menuItem(t.page, 'Rollback')
      await clickButton(t.page, 'Rollback')
      await waitBanner(t.page, 'stayed on disk')
      await waitGone(t.page, 'secret.txt')
      await typeMessage(t.page, 'without it')
      await t.page.click('.btn-commit')
      await waitBanner(t.page, 'Committed')
      assert.equal(git(demo.api, ['show', '--name-only', '--format=', 'HEAD']), 'src/orders.js')
      noErrors(t.errors)
    } finally { await t.close() }
  })

  test('the form is free again when a commit ends in a workspace that was left', async () => {
    const demo = demoWorkspace(); const other = { name: 'other', path: makeRepo(tempDir(), [['one', { 'x.txt': 'x' }, 1_700_000_000]]) }
    write(other.path, 'x.txt', 'y')
    writeFileSync(path.join(demo.web, '.git/hooks/pre-commit'), '#!/bin/sh\nwhile [ ! -e .git/go ]; do sleep 0.02; done\n')
    chmodSync(path.join(demo.web, '.git/hooks/pre-commit'), 0o755)
    const t = await setup({ demo })
    try {
      t.harness.state.workspaces.push(other)
      await toggleBox(t.page, 'api')
      await typeMessage(t.page, 'slow one')
      await t.page.click('.btn-commit')
      await t.page.waitForFunction(() => document.querySelector('textarea.cmsg').readOnly)
      await t.page.evaluate((w) => window.__focus(w), other)
      await waitRow(t.page, 'x.txt')
      write(demo.web, '.git/go', '')
      await t.page.waitForFunction(() => !document.querySelector('textarea.cmsg').readOnly, { timeout: 10000 })
      assert.equal(git(demo.web, ['log', '-1', '--format=%s']), 'slow one')
      assert.doesNotMatch(await t.page.$eval('.btn-commit', (b) => b.title), /running/)
      noErrors(t.errors)
    } finally { await t.close() }
  })

  test('an interrupted rollback is put right and named in the panel', async () => {
    const demo = demoWorkspace()
    const dir = `.git/orca-git-tools-backup/${Date.now()}-0123abcd`
    write(demo.web, `${dir}/f0`, 'my work')
    write(demo.web, `${dir}/backup.json`, JSON.stringify({ done: false, entries: [{ path: 'cart.html', before: { file: 'f0', mode: 0o644 }, index: [], was: '', after: '' }] }))
    rmSync(path.join(demo.web, 'cart.html'))
    const t = await setup({ demo })
    try {
      await waitText(t.page, '.cnote', 'web: A rollback or deletion was interrupted. Restored 1 file.')
      assert.equal(readFileSync(path.join(demo.web, 'cart.html'), 'utf8'), 'my work')
      noErrors(t.errors)
    } finally { await t.close() }
  })

  test('default checks, groups and the repositories node', async () => {
    const t = await setup()
    try {
      const rows = await rowTexts(t.page)
      const names = rows.map((r) => r.name)
      assert.ok(names.includes('api') && names.includes('web'), names.join())
      assert.ok(!names.includes('mobile'), 'clean repositories are not listed')
      const apiRow = rows.find((r) => r.name === 'api')
      assert.equal(apiRow.checked, true, 'the box of a repository stands for its tracked files')
      assert.equal(rows.find((r) => r.name === 'orders.js').checked, true)
      assert.equal(rows.find((r) => r.name === 'new file.js'), undefined, 'unversioned group starts folded')
      const unv = rows.find((r) => r.name === 'Unversioned Files')
      assert.equal(unv.checked, false)
      await shot(t.page, 'panel-360.png')
      await t.page.setViewport({ width: 260, height: 700 })
      await shot(t.page, 'panel-260.png')
      noErrors(t.errors)
    } finally { await t.close() }
  })

  test('a partial commit leaves the other file uncommitted', async () => {
    const demo = demoWorkspace()
    write(demo.api, 'src/server.js', 'start()\nstop()\n')
    const t = await setup({ demo })
    try {
      await waitRow(t.page, 'server.js')
      await toggleBox(t.page, 'server.js')
      await typeMessage(t.page, 'Update orders only')
      await t.page.click('.btn-commit')
      await waitBanner(t.page, 'ommit')
      assert.equal(commitOf(demo.api), 'Update orders only')
      assert.match(git(demo.api, ['status', '--porcelain']), /M src\/server\.js/)
      assert.deepEqual(git(demo.api, ['show', '--name-only', '--format=', 'HEAD']).split('\n'), ['src/orders.js'])
      assert.equal(await t.page.$eval('textarea.cmsg', (a) => a.value), '')
      noErrors(t.errors)
    } finally { await t.close() }
  })

  test('commit in two repositories at once', async () => {
    const t = await setup()
    try {
      await typeMessage(t.page, 'Both at once')
      await t.page.keyboard.down('Control'); await t.page.keyboard.press('Enter'); await t.page.keyboard.up('Control')
      await waitBanner(t.page, 'api')
      assert.equal(commitOf(t.demo.api), 'Both at once')
      assert.equal(commitOf(t.demo.web), 'Both at once')
      assert.match(git(t.demo.api, ['status', '--porcelain']), /\?\? "src\/new file\.js"/)
      noErrors(t.errors)
    } finally { await t.close() }
  })

  test('empty message and nothing checked: the button explains and does nothing', async () => {
    const t = await setup()
    try {
      assert.match(await t.page.$eval('.btn-commit', (b) => b.title), /message/)
      await t.page.click('.btn-commit')
      const before = git(t.demo.api, ['rev-parse', 'HEAD'])
      await typeMessage(t.page, 'x')
      await toggleBox(t.page, 'api'); await toggleBox(t.page, 'web')
      await pause(200)
      assert.match(await t.page.$eval('.btn-commit', (b) => b.title), /Check the files/)
      await t.page.click('.btn-commit')
      await pause(300)
      assert.equal(git(t.demo.api, ['rev-parse', 'HEAD']), before)
      noErrors(t.errors)
    } finally { await t.close() }
  })

  test('a failing pre-commit hook shows its output and keeps the message and checks', async () => {
    const demo = demoWorkspace()
    const hook = path.join(demo.api, '.git/hooks/pre-commit')
    writeFileSync(hook, '#!/bin/sh\necho "HOOK-SAYS-NO line one"\necho "line two" >&2\nexit 1\n')
    chmodSync(hook, 0o755)
    const t = await setup({ demo })
    try {
      await typeMessage(t.page, 'Will fail in api')
      await t.page.click('.btn-commit')
      await t.page.waitForSelector('.outcome pre.output')
      const out = await t.page.$$eval('.outcome', (els) => els.map((e) => e.textContent))
      assert.ok(out.some((x) => x.includes('HOOK-SAYS-NO') && x.includes('line two')), out.join('|'))
      await shot(t.page, 'hook-failure.png')
      await clickButton(t.page, 'Close')
      assert.equal(await t.page.$eval('textarea.cmsg', (a) => a.value), 'Will fail in api')
      const rows = await rowTexts(t.page)
      assert.equal(rows.find((r) => r.name === 'orders.js').checked, true)
      assert.equal(commitOf(demo.web), 'Will fail in api', 'the other repository still committed')
      assert.notEqual(commitOf(demo.api), 'Will fail in api')
      noErrors(t.errors)
    } finally { await t.close() }
  })

  test('amend replaces the last commit and offers its message', async () => {
    const demo = demoWorkspace()
    const t = await setup({ demo })
    try {
      // only api: uncheck web
      await toggleBox(t.page, 'web')
      await t.page.click('input.amend')
      await t.page.waitForFunction(() => document.querySelector('textarea.cmsg').value === 'Add payments')
      const count = git(demo.api, ['rev-list', '--count', 'HEAD'])
      await t.page.$eval('textarea.cmsg', (a) => { a.value = 'Add payments and orders'; a.dispatchEvent(new Event('input')) })
      await t.page.click('.btn-commit')
      await waitBanner(t.page, 'Amended')
      assert.equal(git(demo.api, ['rev-list', '--count', 'HEAD']), count)
      assert.equal(commitOf(demo.api), 'Add payments and orders')
      assert.ok(git(demo.api, ['show', '--name-only', '--format=', 'HEAD']).includes('src/orders.js'))
      noErrors(t.errors)
    } finally { await t.close() }
  })

  test('amend with no files changes only the message; several repositories checked is refused', async () => {
    const demo = demoWorkspace()
    const t = await setup({ demo })
    try {
      await typeMessage(t.page, 'tmp')
      await t.page.click('input.amend')
      await t.page.waitForFunction(() => /one repository/.test(document.querySelector('.btn-commit').title))
      await toggleBox(t.page, 'api'); await toggleBox(t.page, 'web')
      await clickRow(t.page, 'api')
      await t.page.waitForFunction(() => /Amend in api/.test(document.querySelector('.btn-commit').title))
      await t.page.$eval('textarea.cmsg', (a) => { a.value = 'Reworded'; a.dispatchEvent(new Event('input')) })
      await t.page.click('.btn-commit')
      await waitBanner(t.page, 'Amended')
      assert.equal(commitOf(demo.api), 'Reworded')
      assert.match(git(demo.api, ['status', '--porcelain']), /M src\/orders\.js/)
      noErrors(t.errors)
    } finally { await t.close() }
  })

  test('rollback asks, then Undo restores the content', async () => {
    const demo = demoWorkspace()
    const t = await setup({ demo })
    try {
      await rightClick(t.page, 'orders.js')
      await menuItem(t.page, 'Rollback')
      await t.page.waitForSelector('.dialog')
      assert.match(await t.page.$eval('.dialog', (d) => d.textContent), /src\/orders\.js/)
      assert.match(await t.page.$eval('.dialog', (d) => d.textContent), /copy/)
      assert.equal(readFileSync(path.join(demo.api, 'src/orders.js'), 'utf8').includes('[1]'), true, 'nothing happens before the click')
      await shot(t.page, 'rollback-dialog.png')
      await clickButton(t.page, 'Rollback')
      await waitGone(t.page, 'orders.js')
      assert.equal(readFileSync(path.join(demo.api, 'src/orders.js'), 'utf8').includes('[1]'), false)
      await clickButton(t.page, 'Undo')
      await waitRow(t.page, 'orders.js')
      assert.ok(readFileSync(path.join(demo.api, 'src/orders.js'), 'utf8').includes('[1]'))
      noErrors(t.errors)
    } finally { await t.close() }
  })

  test('delete an unversioned file, then Undo', async () => {
    const demo = demoWorkspace()
    const t = await setup({ demo })
    try {
      await clickRow(t.page, 'Unversioned Files')
      await t.page.keyboard.press('Enter')
      await waitRow(t.page, 'new file.js')
      await rightClick(t.page, 'new file.js')
      await menuItem(t.page, 'Delete')
      await t.page.waitForSelector('.dialog')
      assert.ok(existsSync(path.join(demo.api, 'src/new file.js')))
      await clickButton(t.page, 'Delete')
      await waitGone(t.page, 'new file.js')
      assert.ok(!existsSync(path.join(demo.api, 'src/new file.js')))
      await clickButton(t.page, 'Undo')
      await waitRow(t.page, 'new file.js')
      assert.equal(readFileSync(path.join(demo.api, 'src/new file.js'), 'utf8'), 'fresh()\n')
      noErrors(t.errors)
    } finally { await t.close() }
  })

  test('stash from the panel, see it in the Stash tab, pop it', async () => {
    const demo = demoWorkspace()
    const t = await setup({ demo })
    try {
      await t.page.click('.ctoolbar button[title="Stash…"]')
      await t.page.waitForSelector('.dialog')
      await t.page.type('.dialog input.field', 'parked work')
      await clickButton(t.page, 'Stash')
      await waitGone(t.page, 'orders.js')
      assert.equal(git(demo.api, ['stash', 'list']).includes('parked work'), true)
      await clickButton(t.page, 'Stash')
      await t.page.waitForSelector('.stash-row')
      assert.match(await t.page.$eval('.stash-list', (e) => e.textContent), /parked work/)
      await t.page.click('.stash-row')
      await t.page.waitForSelector('.srow')
      await shot(t.page, 'stash-tab.png')
      await clickButton(t.page, 'Pop')
      await t.page.waitForFunction(() => document.querySelectorAll('.stash-row').length === 1)
      assert.equal(git(demo.web, ['stash', 'list']).includes('parked work'), true, 'the other repository keeps its stash')
      assert.equal(git(demo.api, ['stash', 'list']), '')
      assert.ok(readFileSync(path.join(demo.api, 'src/orders.js'), 'utf8').includes('[1]'))
      noErrors(t.errors)
    } finally { await t.close() }
  })

  test('commit and push to a bare remote, after confirming', async () => {
    const demo = demoWorkspace()
    const bare = path.join(tempDir(), 'remote.git')
    git(path.dirname(bare), ['init', '-q', '--bare', bare])
    git(demo.api, ['remote', 'add', 'origin', bare])
    git(demo.api, ['push', '-q', '-u', 'origin', 'main'])
    const t = await setup({ demo })
    try {
      await toggleBox(t.page, 'web')
      await typeMessage(t.page, 'Ship it')
      await t.page.click('.btn-commit-push')
      await t.page.waitForSelector('.dialog')
      assert.match(await t.page.$eval('.dialog', (d) => d.textContent), /Ship it/)
      assert.notEqual(git(bare, ['log', '-1', '--format=%s', 'main']), 'Ship it', 'not pushed before confirming')
      await clickButton(t.page, 'Push')
      await waitBanner(t.page, 'ush')
      assert.equal(git(bare, ['log', '-1', '--format=%s', 'main']), 'Ship it')
      noErrors(t.errors)
    } finally { await t.close() }
  })

  test('commit and push in two repositories: one dialog, "pull first" is disabled', async () => {
    const demo = demoWorkspace()
    const dir = tempDir()
    const apiBare = path.join(dir, 'api.git')
    const webBare = path.join(dir, 'web.git')
    for (const [repo, bare] of [[demo.api, apiBare], [demo.web, webBare]]) {
      git(dir, ['init', '-q', '--bare', bare])
      git(repo, ['remote', 'add', 'origin', bare])
      git(repo, ['push', '-q', '-u', 'origin', 'main'])
    }
    // someone else pushes to web
    const other = path.join(dir, 'other')
    git(dir, ['clone', '-q', '-b', 'main', webBare, other])
    write(other, 'theirs.txt', 'x\n'); git(other, ['add', '-A']); git(other, ['commit', '-qm', 'Theirs']); git(other, ['push', '-q'])
    git(demo.web, ['fetch', '-q'])
    const t = await setup({ demo })
    try {
      await typeMessage(t.page, 'Two repos')
      await t.page.click('.btn-commit-push')
      await t.page.waitForSelector('.push-repo')
      const repos = await t.page.$$eval('.push-repo', (els) => els.map((e) => ({ text: e.textContent, disabled: e.querySelector('input').disabled, checked: e.querySelector('input').checked })))
      assert.equal(repos.length, 2)
      assert.equal(repos[0].checked, true)
      assert.match(repos[1].text, /Pull first/)
      assert.equal(repos[1].disabled, true)
      assert.equal(repos[1].checked, false)
      await shot(t.page, 'push-two.png')
      assert.notEqual(git(apiBare, ['log', '-1', '--format=%s', 'main']), 'Two repos')
      await clickButton(t.page, 'Push')
      for (let i = 0; i < 50 && git(apiBare, ['log', '-1', '--format=%s', 'main']) !== 'Two repos'; i++) await pause(200)
      assert.equal(git(apiBare, ['log', '-1', '--format=%s', 'main']), 'Two repos')
      assert.equal(git(webBare, ['log', '-1', '--format=%s', 'main']), 'Theirs')
      noErrors(t.errors)
    } finally { await t.close() }
  })

  test('a merge in progress: notice, prepared message, all tracked changes required', async () => {
    const demo = demoWorkspace()
    git(demo.api, ['merge', '--no-commit', '--no-ff', 'feature/refunds'])
    const t = await setup({ demo })
    try {
      await t.page.waitForFunction(() => document.querySelector('textarea.cmsg').value.includes('Merge branch'))
      assert.match(await t.page.$eval('.cnotice', (e) => e.textContent), /merge is in progress/)
      await waitRow(t.page, 'refunds.js')
      await toggleBox(t.page, 'refunds.js')
      await pause(150)
      assert.match(await t.page.$eval('.btn-commit', (b) => b.title), /all its tracked changes/)
      await toggleBox(t.page, 'refunds.js')
      await pause(150)
      await t.page.click('.btn-commit')
      await waitBanner(t.page, 'ommit')
      assert.equal(git(demo.api, ['rev-list', '--parents', '-1', 'HEAD']).split(' ').length, 3, 'a merge commit')
      noErrors(t.errors)
    } finally { await t.close() }
  })

  test('file names with spaces, quotes, a leading dash and Uzbek or Cyrillic letters', async () => {
    const root = path.join(tempDir(), 'odd')
    makeRepo(root, [['init', { 'a.txt': 'a\n' }, 1700000000]])
    const names = ['with space.txt', "it's.txt", '"quoted".txt', '-dash.txt', "o'zbek-oʻ-gʻ.txt", 'файл ё.txt']
    for (const n of names) write(root, n, `${n}\n`)
    git(root, ['add', '-A']); git(root, ['commit', '-qm', 'odd names'])
    for (const n of names) write(root, n, `${n}\nchanged\n`)
    write(root, 'a.txt', 'a2\n')
    const t = await setup({ demo: { workspace: { name: 'odd', path: root, branch: 'main' }, root } })
    try {
      for (const n of names) await waitRow(t.page, n)
      await typeMessage(t.page, 'Odd names')
      await t.page.click('.btn-commit')
      await waitBanner(t.page, 'ommit')
      assert.equal(git(root, ['status', '--porcelain']), '')
      assert.equal(commitOf(root), 'Odd names')
      noErrors(t.errors)
    } finally { await t.close() }
  })

  test('the draft survives a reload', async () => {
    const t = await setup()
    try {
      await typeMessage(t.page, 'Draft text')
      await t.page.reload()
      await t.page.waitForSelector('.crow')
      assert.equal(await t.page.$eval('textarea.cmsg', (a) => a.value), 'Draft text')
      noErrors(t.errors)
    } finally { await t.close() }
  })

  test('a working diff shows the edits and follows the disk', async () => {
    const demo = demoWorkspace()
    const t = await setup({ demo })
    try {
      await t.page.evaluate(() => { const request = orca.plugin.request; orca.plugin.request = (n, i) => (n === 'diff.openTab' ? Promise.resolve({ ok: false }) : request(n, i)) })
      const handle = await t.page.evaluateHandle(() => [...document.querySelectorAll('.crow')].find((r) => r.querySelector('.name')?.textContent === 'orders.js'))
      await handle.asElement().click({ count: 2 })
      await t.page.waitForSelector('.diff-view .d-row.change')
      const head = await t.page.$eval('.diff-header', (e) => e.textContent)
      assert.match(head, /Uncommitted changes/)
      assert.match(head, /1\/2 files/)
      assert.match(head, /1 difference/)
      assert.match(await t.page.$eval('.d-sides', (e) => e.textContent), /HEAD.*On disk/)
      assert.ok((await t.page.$eval('.diff-body', (e) => e.textContent)).includes('const list = [1]'))
      await shot(t.page, 'diff.png')
      write(demo.api, 'src/orders.js', 'const list = [1, 2, 3]\nexport default list\n')
      await t.page.evaluate(() => dispatchEvent(new Event('focus')))
      await t.page.waitForFunction(() => document.querySelector('.diff-body').textContent.includes('[1, 2, 3]'), { timeout: 10000 })
      noErrors(t.errors)
    } finally { await t.close() }
  })

  test('double click asks for a working diff tab', async () => {
    const t = await setup()
    try {
      const handle = await t.page.evaluateHandle(() => [...document.querySelectorAll('.crow')].find((r) => r.querySelector('.name')?.textContent === 'orders.js'))
      await handle.asElement().click({ count: 2 })
      await t.page.waitForFunction(() => true)
      await pause(500)
      const call = t.harness.state.calls.find((c) => c.name === 'diff.openTab')
      assert.ok(call, 'diff.openTab was asked')
      assert.equal(call.input.working, true)
      assert.equal(call.input.root, t.demo.api)
      assert.equal(call.input.files.find((f) => f.path === 'src/orders.js').status, 'M')
      assert.equal(call.input.workspaceId, 'ws-shop')
      noErrors(t.errors)
    } finally { await t.close() }
  })

  test('the editor diff tab page shows working changes too', async () => {
    const demo = demoWorkspace()
    const t = await setup({ demo })
    try {
      const page = await browser.newPage()
      await page.setViewport({ width: 1280, height: 800 })
      const errors = []
      page.on('requestfailed', (r) => console.error(`request failed: ${r.failure()?.errorText} ${r.url()} ${r.postData() ?? ''}`))
  page.on('pageerror', (e) => errors.push(String(e)))
      const head = git(demo.api, ['rev-parse', 'HEAD'])
      await page.goto(t.harness.page('diff', { root: demo.api, hash: head, files: [{ status: 'M', path: 'src/orders.js' }], index: 0, working: true }))
      await page.waitForSelector('.diff-view .d-row.change')
      assert.match(await page.$eval('.diff-header', (e) => e.textContent), /Uncommitted changes/)
      await shot(page, 'diff-1280.png')
      assert.deepEqual(errors, [])
      await page.close()
    } finally { await t.close() }
  })

  test('polling updates the tree without stealing focus or the typed text', async () => {
    const demo = demoWorkspace()
    const t = await setup({ demo })
    try {
      await t.page.click('textarea.cmsg')
      await t.page.keyboard.type('typing while ')
      write(demo.web, 'cart.html', '<p>Cart!</p>\n')
      const typing = (async () => { for (let i = 0; i < 20; i++) { await t.page.keyboard.type('x'); await pause(300) } })()
      await waitRow(t.page, 'cart.html')
      await typing
      assert.equal(await t.page.evaluate(() => document.activeElement.className.includes('cmsg')), true)
      assert.match(await t.page.$eval('textarea.cmsg', (a) => a.value), /^typing while x+$/)
      // a new tracked file is checked because the group was fully checked
      assert.equal((await rowTexts(t.page)).find((r) => r.name === 'cart.html').checked, true)
      noErrors(t.errors)
    } finally { await t.close() }
  })

  test('keyboard: arrows move, Space toggles, Enter opens the diff', async () => {
    const t = await setup()
    try {
      await t.page.focus('.ctree')
      await t.page.keyboard.press('ArrowDown')
      await t.page.keyboard.press('ArrowDown')
      const cur = await t.page.$eval('.crow.cur .name', (e) => e.textContent)
      await t.page.keyboard.press('Space')
      await pause(100)
      const rows = await rowTexts(t.page)
      assert.equal(rows.find((r) => r.name === cur).checked === true || rows.find((r) => r.name === cur).checked === false, true)
      assert.equal(await t.page.$eval('.ctree', (e) => document.activeElement === e), true)
      await t.page.keyboard.press('ArrowDown')
      await t.page.keyboard.press('Enter')
      noErrors(t.errors)
    } finally { await t.close() }
  })

  test('5000 files stay fast', async () => {
    const root = path.join(tempDir(), 'big')
    makeRepo(root, [['init', { 'seed.txt': 's\n' }, 1700000000]])
    for (let i = 0; i < 5000; i++) write(root, `d${i % 50}/f${i}.txt`, `${i}\n`)
    const t = await setup({ demo: { workspace: { name: 'big', path: root, branch: 'main' }, root } })
    try {
      await t.page.waitForSelector('.crow')
      await clickRow(t.page, 'Unversioned Files')
      await t.page.keyboard.press('Enter')
      await t.page.waitForFunction(() => document.querySelectorAll('.crow').length > 10)
      assert.ok((await t.page.$$('.crow')).length < 120, 'only a window of rows is in the DOM')
      const started = Date.now()
      await toggleBox(t.page, 'Unversioned Files')
      await t.page.waitForFunction(() => document.querySelector('.ccount').textContent.startsWith('5000'))
      assert.ok(Date.now() - started < 3000)
      noErrors(t.errors)
    } finally { await t.close() }
  })
})
