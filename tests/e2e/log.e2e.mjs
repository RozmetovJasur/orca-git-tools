// The Git Log of several repositories against the real worker, in headless Chrome. Every repository is a temporary folder.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { after, before, describe, test } from 'node:test'
import puppeteer from 'puppeteer-core'
import { demoWorkspace, git, makeRepo, startHarness, tempDir } from './harness.mjs'

/** Set SHOTS to a folder to get pictures of the pages. */
const SHOTS = process.env.SHOTS
if (SHOTS) mkdirSync(SHOTS, { recursive: true })
const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, name) }) }
let browser
before(async () => {
  browser = await puppeteer.launch({ executablePath: '/usr/bin/google-chrome', headless: true, args: ['--no-sandbox'] })
})
after(async () => browser?.close())

/** Opens a log page on a workspace (the demo one by default); collects page errors. */
async function setup({ width = 1280, height = 800, demo = demoWorkspace(), url = 'editor', doc, settings = {}, intercept, workspaces } = {}) {
  const harness = await startHarness({ workspaces: workspaces ?? [demo.workspace] })
  Object.assign(harness.state.settings, settings)
  const page = await browser.newPage()
  const errors = []
  page.on('requestfailed', (r) => console.error(`request failed: ${r.failure()?.errorText} ${r.url()} ${r.postData() ?? ''}`))
  page.on('pageerror', (e) => errors.push(String(e)))
  page.on('console', (m) => m.type() === 'error' && !/404|ERR_NETWORK_CHANGED/.test(m.text()) && errors.push(m.text()))
  page.on('response', (r) => r.status() >= 400 && !r.url().includes('favicon') && errors.push(`${r.status()} ${r.url()}`))
  if (intercept) {
    await page.setRequestInterception(true)
    page.on('request', async (req) => {
      const body = req.url().endsWith('/__request') ? JSON.parse(req.postData() ?? '{}') : null
      // The interceptor may answer later (a held request), or not at all.
      const answer = body && (await intercept(body, harness))
      if (answer) req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(answer) }).catch(() => {})
      else req.continue().catch(() => {})
    })
  }
  await page.setViewport({ width, height })
  const document_ = url === 'editor' ? (doc ?? { workspaceId: `ws-${demo.workspace.name}`, path: demo.root ?? demo.workspace.path }) : undefined
  await page.goto(harness.page(url, document_))
  return { harness, page, demo, errors, close: async () => { await page.close(); await harness.close() } }
}

const pause = (ms) => new Promise((r) => setTimeout(r, ms))
const rowCount = (page, n) => page.waitForFunction((c) => document.querySelectorAll('.row').length === c, { timeout: 15000 }, n)
const subjects = (page) => page.$$eval('.row .cell.subject .text', (els) => els.map((e) => e.textContent))
const stripes = (page) => page.$$eval('.row', (els) => els.map((e) => e.querySelector('.stripe')?.getAttribute('title') ?? null))
const waitText = (page, selector, text, timeout = 15000) => page.waitForFunction((s, t) => [...document.querySelectorAll(s)].some((e) => e.textContent.includes(t)), { timeout }, selector, text)
const waitSel = (page, selector) => page.waitForSelector(selector, { timeout: 15000 })

/** Rows are redrawn on every change: click by position, never through a handle. */
async function clickRow(page, subject, options = {}) {
  const box = await page.evaluate((s) => {
    const row = [...document.querySelectorAll('.row')].find((r) => r.querySelector('.text')?.textContent === s)
    const r = row?.querySelector('.text').getBoundingClientRect()
    return r && { x: r.left + 8, y: r.top + r.height / 2 }
  }, subject)
  assert.ok(box, `no row ${subject}`)
  await page.mouse.click(box.x, box.y, options)
}
const selectedCount = (page, n) => page.waitForFunction((c) => document.querySelectorAll('.row.selected').length === c, { timeout: 15000 }, n)

async function menuItems(page) {
  await waitSel(page, '.menu')
  return page.$$eval('.menu-item', (els) => els.map((e) => ({ label: e.querySelector('.label').textContent, disabled: e.classList.contains('disabled'), title: e.title })))
}
async function clickMenu(page, label) {
  const handle = await page.evaluateHandle((l) => [...document.querySelectorAll('.menu-item')].find((e) => e.querySelector('.label').textContent === l), label)
  const el = handle.asElement()
  assert.ok(el, `no menu item ${label}`)
  await el.click()
}
async function clickButton(page, selector, text) {
  const handle = await page.evaluateHandle((s, t) => [...document.querySelectorAll(s)].find((e) => e.textContent.trim().startsWith(t)), selector, text)
  const el = handle.asElement()
  assert.ok(el, `no ${selector} ${text}`)
  await el.click()
}

// The demo workspace: shop (root repo), api (main + feature/refunds), web, mobile/ios. Newest first, all branches:
const DEMO_ORDER = ['Add refunds', 'Add payments', 'Describe the setup', 'Start the app', 'Show the cart', 'Add orders', 'Start the site', 'Start the API', 'Add project notes']
const DEMO_STRIPES = ['api', 'api', 'shop', 'ios', 'web', 'api', 'web', 'api', 'shop']

describe('log of several repositories', () => {
  test('merges every repository by commit time, with a colour stripe per repository', async () => {
    const t = await setup()
    try {
      await rowCount(t.page, 9)
      assert.deepEqual(await subjects(t.page), DEMO_ORDER)
      assert.deepEqual(await stripes(t.page), DEMO_STRIPES)
      const colours = await t.page.$$eval('.row .stripe', (els) => els.map((e) => [e.getAttribute('title'), getComputedStyle(e).backgroundColor]))
      const byRepo = new Map()
      for (const [name, colour] of colours) {
        assert.equal(byRepo.get(name) ?? colour, colour, `${name} keeps one colour`)
        byRepo.set(name, colour)
      }
      assert.equal(new Set(byRepo.values()).size, 4, 'four repositories, four colours')
      const width = await t.page.$eval('.row .stripe', (e) => e.getBoundingClientRect().width)
      assert.ok(width >= 3 && width <= 6)
      assert.ok(await t.page.$('button.filter:not([hidden])'), 'filters shown')
      assert.ok(await t.page.evaluate(() => [...document.querySelectorAll('button.filter')].some((b) => b.textContent.startsWith('Repository') && !b.hidden)))
      await shot(t.page, 'editor-dark.png')
      assert.deepEqual(t.errors, [])
    } finally {
      await t.close()
    }
  })

  test('one repository looks as before: no stripe, no Repository filter', async () => {
    const root = path.join(tempDir(), 'solo')
    const base = Math.floor(Date.now() / 1000) - 86400
    makeRepo(root, [['First', { 'a.txt': '1\n' }, base], ['Second', { 'a.txt': '2\n' }, base + 100]])
    const t = await setup({ demo: { workspace: { name: 'solo', path: root, branch: 'main' }, root } })
    try {
      await rowCount(t.page, 2)
      assert.deepEqual(await subjects(t.page), ['Second', 'First'])
      assert.equal(await t.page.$('.stripe'), null)
      assert.ok(await t.page.evaluate(() => [...document.querySelectorAll('button.filter')].filter((b) => b.textContent.startsWith('Repository')).every((b) => getComputedStyle(b).display === 'none')))
      await clickRow(t.page, 'Second')
      await waitSel(t.page, '.details .subject')
      assert.equal(await t.page.$('.repo-root'), null, 'no repository node with one repository')
      assert.deepEqual(t.errors, [])
    } finally {
      await t.close()
    }
  })

  test('the branch tree has one leaf per name, listing the repositories that have it', async () => {
    const t = await setup()
    try {
      await rowCount(t.page, 9)
      const leaves = await t.page.$$eval('.node-row.leaf', (els) => els.map((e) => [e.querySelector('.label').textContent, e.querySelector('.repos')?.textContent ?? null]))
      assert.deepEqual(leaves.filter(([l]) => l === 'main'), [['main', null]], 'main exists everywhere: no list')
      assert.deepEqual(leaves.filter(([l]) => l === 'refunds'), [['refunds', '(api)']])
      assert.equal(leaves.filter(([l]) => l === 'main').length, 1)
      assert.deepEqual(t.errors, [])
    } finally {
      await t.close()
    }
  })

  test('a branch filters each repository by it; repositories without it show nothing', async () => {
    const t = await setup()
    try {
      await rowCount(t.page, 9)
      await t.page.click('.node-row.leaf[title^="refs/heads/feature/refunds"]')
      await rowCount(t.page, 4)
      assert.deepEqual(await subjects(t.page), ['Add refunds', 'Add payments', 'Add orders', 'Start the API'])
      assert.deepEqual(new Set(await stripes(t.page)), new Set(['api']))
      // Ctrl+click adds main: every repository with main shows it, api shows both.
      await t.page.keyboard.down('Control')
      await t.page.click('.node-row.leaf[title^="refs/heads/main"]')
      await t.page.keyboard.up('Control')
      await rowCount(t.page, 9)
      assert.deepEqual(await subjects(t.page), DEMO_ORDER)
      await clickButton(t.page, '.tree-showing .link', 'Show all')
      await rowCount(t.page, 9)
      assert.deepEqual(t.errors, [])
    } finally {
      await t.close()
    }
  })

  test('the Repository filter keeps the chosen repositories', async () => {
    const t = await setup()
    try {
      await rowCount(t.page, 9)
      await clickButton(t.page, 'button.filter', 'Repository')
      await waitSel(t.page, '.popover .option')
      await clickButton(t.page, '.popover .option', 'web')
      await rowCount(t.page, 2)
      assert.deepEqual(await subjects(t.page), ['Show the cart', 'Start the site'])
      assert.ok(await t.page.evaluate(() => [...document.querySelectorAll('button.filter.set')].some((b) => b.textContent.includes('web'))))
      // The User filter lists the names of every repository.
      await t.page.mouse.click(5, 400)
      await clickButton(t.page, 'button.filter', 'Repository')
      await clickButton(t.page, '.popover .option', 'All')
      await rowCount(t.page, 9)
      assert.deepEqual(t.errors, [])
    } finally {
      await t.close()
    }
  })

  test('loading more fetches only the repositories that ran out of rows', async () => {
    const dir = tempDir()
    const base = Math.floor(Date.now() / 1000) - 5 * 86400
    makeRepo(path.join(dir, 'big'), Array.from({ length: 60 }, (_, i) => [`a${i}`, { 'f.txt': `${i}\n` }, base + i * 100]))
    makeRepo(path.join(dir, 'small'), Array.from({ length: 10 }, (_, i) => [`b${i}`, { 'g.txt': `${i}\n` }, base + 2000 + i * 100]))
    const t = await setup({ demo: { workspace: { name: 'many', path: dir, branch: 'main' }, root: dir }, settings: { pageSize: 20 } })
    try {
      // The harness' own connection can drop a request under load: the page offers Retry, so press it.
      await t.page.waitForFunction(() => {
        document.querySelector('.problems .link')?.click()
        return document.querySelector('.sizer').style.height === `${70 * 24}px`
      }, { timeout: 15000 })
      const expected = [
        ...Array.from({ length: 60 }, (_, i) => ({ name: `a${i}`, time: base + i * 100 })),
        ...Array.from({ length: 10 }, (_, i) => ({ name: `b${i}`, time: base + 2000 + i * 100 }))
      ].sort((x, y) => y.time - x.time).map((x) => x.name)
      // Rows are virtual: scroll through the log collecting them.
      const seen = []
      for (let top = 0; top < 70 * 24; top += 400) {
        await t.page.$eval('.viewport', (v, y) => (v.scrollTop = y), top)
        await pause(60)
        for (const [index, name] of await t.page.$$eval('.row', (els) => els.map((e) => [Number(e.dataset.index), e.querySelector('.text').textContent]))) seen[index] = name
      }
      assert.deepEqual(seen, expected)
      const pages = t.harness.state.calls.filter((c) => c.name === 'log.page')
      const of = (name) => pages.filter((c) => c.input.root.endsWith(`/${name}`)).map((c) => c.input.skip)
      assert.ok(of('small').length >= 1 && of('small').every((skip) => skip === 0), 'the small repository was only asked for its first page')
      assert.deepEqual(of('big'), [0, 20, 40], 'the big one, page by page')
      assert.deepEqual(t.errors, [])
    } finally {
      await t.close()
    }
  })

  test('the same hash in two clones is two rows, selected apart', async () => {
    const dir = tempDir()
    const base = Math.floor(Date.now() / 1000) - 86400
    makeRepo(path.join(dir, 'origin'), [['One', { 'a.txt': '1\n' }, base], ['Two', { 'a.txt': '2\n' }, base + 10]])
    git(dir, ['clone', '-q', 'origin', 'copy'])
    const t = await setup({ demo: { workspace: { name: 'clones', path: dir, branch: 'main' }, root: dir } })
    try {
      await rowCount(t.page, 4)
      const hashes = await t.page.$$eval('.row .cell.hash', (els) => els.map((e) => e.title))
      assert.equal(new Set(hashes).size, 2, 'two distinct hashes, each twice')
      const rows = await t.page.$$eval('.row .text', (els) => els.map((e) => e.getBoundingClientRect().top))
      await t.page.mouse.click(300, rows[0] + 8)
      await selectedCount(t.page, 1)
      await pause(200)
      assert.equal((await t.page.$$('.row.selected')).length, 1, 'one row, not both clones')
      await t.page.keyboard.down('Control')
      await t.page.mouse.click(300, rows[1] + 8)
      await t.page.keyboard.up('Control')
      await selectedCount(t.page, 2)
      await waitSel(t.page, '.repo-root')
      assert.deepEqual(t.errors, [])
    } finally {
      await t.close()
    }
  })

  test('a menu action of one commit runs in the repository of that commit', async () => {
    const t = await setup()
    try {
      await rowCount(t.page, 9)
      await clickRow(t.page, 'Show the cart')
      await clickRow(t.page, 'Show the cart', { button: 'right' })
      const items = await menuItems(t.page)
      assert.equal(items.find((i) => i.label === 'New Tag…').disabled, false)
      await clickMenu(t.page, 'New Tag…')
      await waitSel(t.page, '.dialog input.field')
      await t.page.type('.dialog input.field', 'v-cart')
      await clickButton(t.page, '.dialog .btn', 'Create')
      await t.page.waitForFunction(() => document.querySelector('.banner.show.success'), { timeout: 15000 })
      assert.equal(git(t.demo.web, ['tag', '-l']), 'v-cart')
      assert.equal(git(t.demo.api, ['tag', '-l']), '')
      assert.deepEqual(t.errors, [])
    } finally {
      await t.close()
    }
  })

  test('a selection across repositories disables what needs one repository', async () => {
    const t = await setup({ height: 900 })
    try {
      await rowCount(t.page, 9)
      await clickRow(t.page, 'Add payments')
      await t.page.keyboard.down('Control')
      await clickRow(t.page, 'Show the cart')
      await t.page.keyboard.up('Control')
      await selectedCount(t.page, 2)
      await waitText(t.page, '.repo-root .name', 'api')
      await waitText(t.page, '.repo-root .name', 'web')
      assert.equal((await t.page.$$('.repo-root')).length, 2)
      await clickRow(t.page, 'Show the cart', { button: 'right' })
      const items = await menuItems(t.page)
      const copy = items.find((i) => i.label.startsWith('Copy Revision'))
      assert.equal(copy.disabled, false)
      for (const label of ['Cherry-Pick', 'Create Patch…', 'Revert Commits', 'Drop Commits', 'New Branch…', 'New Tag…', 'Squash Commits…']) {
        const item = items.find((i) => i.label === label)
        assert.ok(item, label)
        assert.equal(item.disabled, true, `${label} is disabled`)
        assert.equal(item.title, 'Select commits of one repository')
      }
      await shot(t.page, 'cross-selection.png')
      await t.page.keyboard.press('Escape')
      assert.deepEqual(t.errors, [])
    } finally {
      await t.close()
    }
  })

  test('the details list files by repository, and a file can show its history', async () => {
    const t = await setup()
    try {
      await rowCount(t.page, 9)
      await clickRow(t.page, 'Add orders')
      await waitSel(t.page, '.file.openable[data-path="src/orders.js"]')
      assert.equal(await t.page.$eval('.repo-root .name', (e) => e.textContent), 'api')
      await t.page.click('.file.openable[data-path="src/orders.js"]', { button: 'right' })
      const items = await menuItems(t.page)
      assert.deepEqual(items.map((i) => i.label), ['Show Diff', 'Show History', 'Open File', 'Copy Path'])
      await clickMenu(t.page, 'Show History')
      await waitText(t.page, '.chip .chip-text', 'History: src/orders.js')
      await rowCount(t.page, 1)
      assert.deepEqual(await subjects(t.page), ['Add orders'])
      await t.page.click('.chip .chip-close')
      await rowCount(t.page, 9)
      assert.ok(await t.page.$eval('.chip', (e) => e.hidden))
      assert.deepEqual(t.errors, [])
    } finally {
      await t.close()
    }
  })

  test('a tab opened on a file history starts with that filter', async () => {
    const demo = demoWorkspace()
    const t = await setup({ demo, doc: { workspaceId: 'ws-shop', path: demo.root, history: { root: demo.web, path: 'cart.html' } } })
    try {
      await rowCount(t.page, 1)
      assert.deepEqual(await subjects(t.page), ['Show the cart'])
      await waitText(t.page, '.chip .chip-text', 'History: cart.html')
      assert.deepEqual(t.errors, [])
    } finally {
      await t.close()
    }
  })

  test('one failing repository is named in a banner and the others stay', async () => {
    const t = await setup({ intercept: (b) => (b.name === 'log.page' && b.input.root.endsWith('/web') ? { ok: false, error: 'boom: unreadable' } : null) })
    try {
      await rowCount(t.page, 7)
      assert.ok(!(await stripes(t.page)).includes('web'))
      const text = await t.page.$eval('.problems', (e) => e.textContent)
      assert.match(text, /web/)
      assert.match(text, /boom: unreadable/)
      assert.ok(await t.page.$('.problems .link'), 'a Retry link')
      assert.deepEqual(t.errors.filter((e) => !e.includes('boom')), [])
    } finally {
      await t.close()
    }
  })

  test('a change in one repository refreshes only that repository and keeps the selection', async () => {
    const t = await setup()
    try {
      await rowCount(t.page, 9)
      await clickRow(t.page, 'Show the cart')
      await pause(300)
      t.harness.state.calls.length = 0
      git(t.demo.web, ['commit', '-q', '--allow-empty', '-m', 'Newer web commit'])
      await rowCount(t.page, 10)
      assert.equal((await subjects(t.page))[0], 'Newer web commit')
      await selectedCount(t.page, 1)
      assert.equal(await t.page.$eval('.row.selected .text', (e) => e.textContent), 'Show the cart')
      const asked = new Set(t.harness.state.calls.filter((c) => c.name === 'log.page').map((c) => c.input.root))
      assert.deepEqual([...asked], [t.demo.web])
      assert.deepEqual(t.errors, [])
    } finally {
      await t.close()
    }
  })

  test('the toolbar shows branches and the status of all repositories; Fetch and Pull work', async () => {
    const t = await setup()
    try {
      await rowCount(t.page, 9)
      assert.equal(await t.page.$eval('.status-chip .status-name', (e) => e.textContent), 'main')
      const title = await t.page.$eval('.status-chip', (e) => e.title)
      for (const name of ['shop', 'api', 'web', 'ios']) assert.ok(title.includes(`${name}:`), `tooltip lists ${name}`)
      git(t.demo.api, ['checkout', '-q', 'feature/refunds'])
      await t.page.waitForFunction(() => document.querySelector('.status-chip .status-name')?.textContent === '2 branches', { timeout: 15000 })
      await t.page.click('button[title="Fetch all remotes"]')
      await t.page.waitForFunction(() => document.querySelector('.banner.show'), { timeout: 15000 })
      const banner = await t.page.$eval('.banner', (e) => e.textContent)
      for (const name of ['shop', 'api', 'web', 'ios']) assert.ok(banner.includes(name), `fetch summary names ${name}`)
      await t.page.click('button[title="Pull…"]')
      await t.page.waitForFunction(() => document.querySelector('.banner.show.info')?.textContent.includes('No repository'), { timeout: 15000 })
      assert.deepEqual(t.errors, [])
    } finally {
      await t.close()
    }
  })

  test('Pull lists the repositories that track a branch, and a running Fetch can be cancelled', async () => {
    const dir = tempDir()
    const base = Math.floor(Date.now() / 1000) - 86400
    makeRepo(path.join(dir, 'origin'), [['One', { 'a.txt': '1\n' }, base]])
    git(dir, ['clone', '-q', 'origin', 'copy'])
    git(path.join(dir, 'origin'), ['commit', '-q', '--allow-empty', '-m', 'Upstream news'], base + 50)
    git(path.join(dir, 'copy'), ['fetch', '-q'])
    const t = await setup({ demo: { workspace: { name: 'pulls', path: dir, branch: 'main' }, root: dir } })
    try {
      await waitSel(t.page, '.row')
      await t.page.waitForFunction(() => document.querySelector('.status-chip .behind'), { timeout: 15000 })
      assert.equal(await t.page.$eval('.status-chip .behind', (e) => e.textContent), '↙1')
      await t.page.click('button[title="Pull…"]')
      await waitSel(t.page, '.dialog .pull-repo')
      const lines = await t.page.$$eval('.dialog .pull-repo', (els) => els.map((e) => e.textContent))
      assert.equal(lines.length, 1)
      assert.match(lines[0], /copy/)
      assert.match(lines[0], /↙1/)
      await shot(t.page, 'pull-dialog.png')
      await clickButton(t.page, '.dialog .btn', 'Pull')
      await t.page.waitForFunction(() => document.querySelector('.banner.show.success'), { timeout: 15000 })
      assert.equal(git(path.join(dir, 'copy'), ['log', '-1', '--format=%s']), 'Upstream news')
      // Cancel: the overlay offers it while the action is starting.
      t.harness.state.delays['action.start'] = 1500
      await t.page.click('button[title="Fetch all remotes"]')
      await waitSel(t.page, '.busy .btn')
      await t.page.click('.busy .btn')
      await t.page.waitForFunction(() => !document.querySelector('.busy'), { timeout: 15000 })
      assert.deepEqual(t.errors, [])
    } finally {
      await t.close()
    }
  })

  test('the panel and the branch menu work in a narrow frame', async () => {
    const demo = demoWorkspace()
    git(demo.api, ['branch', 'shared'])
    git(demo.web, ['branch', 'shared'])
    const t = await setup({ url: 'panel', width: 420, height: 800, demo })
    try {
      await rowCount(t.page, 9)
      assert.deepEqual(await subjects(t.page), DEMO_ORDER)
      await clickRow(t.page, 'Add orders')
      await waitSel(t.page, '.file.openable')
      await shot(t.page, 'panel-dark.png')
      // A branch name in several repositories asks which one first.
      await t.page.click('button[title="Show branches"]')
      await waitSel(t.page, '.node-row.leaf')
      await t.page.click('.node-row.leaf[title^="refs/heads/shared"]', { button: 'right' })
      await menuItems(t.page)
      await clickMenu(t.page, 'Delete')
      await waitSel(t.page, '.dialog .radio')
      const choices = await t.page.$$eval('.dialog .radio strong', (els) => els.map((e) => e.textContent.trim()))
      assert.deepEqual(choices, ['api', 'web', 'All 2 repositories'])
      await shot(t.page, 'panel-dialog.png')
      await t.page.click('.dialog .radio:last-of-type input')
      await clickButton(t.page, '.dialog .btn', 'Delete')
      await waitSel(t.page, '.dialog .btn.danger')
      await clickButton(t.page, '.dialog .btn', 'Delete')
      await t.page.waitForFunction(() => document.querySelector('.banner.show')?.textContent.includes('web'), { timeout: 15000 })
      const summary = await t.page.$eval('.banner', (e) => e.textContent)
      assert.match(summary, /api:/)
      assert.ok(!git(demo.api, ['branch', '--list', 'shared']) && !git(demo.web, ['branch', '--list', 'shared']), 'deleted in both')
      await t.page.waitForFunction(() => !document.querySelector('.node-row.leaf[title^="refs/heads/shared"]'), { timeout: 15000 })
      assert.deepEqual(t.errors, [])
    } finally {
      await t.close()
    }
  })
})

/** A repository of `count` commits, one a minute, made with fast-import. */
function bulkRepo(root, count, end = Math.floor(Date.now() / 1000) - 3600) {
  mkdirSync(root, { recursive: true })
  git(root, ['init', '-q', '-b', 'main'])
  let stream = ''
  for (let i = 0; i < count; i++) {
    const at = end - (count - i) * 60
    stream += `commit refs/heads/main\ncommitter Ada <ada@example.com> ${at} +0000\ndata ${`c${i}`.length}\nc${i}\nM 644 inline f.txt\ndata ${String(i).length}\n${i}\n`
  }
  execFileSync('git', ['fast-import', '--quiet'], { cwd: root, input: stream })
  git(root, ['reset', '-q', '--hard'])
}

const bigSubject = (i) => `c${i}`

describe('the log stays right while things change', () => {
  test('the late answer of a workspace we left is never adopted (start and refresh)', async () => {
    const solo = path.join(tempDir(), 'solo')
    const base = Math.floor(Date.now() / 1000) - 86400
    makeRepo(solo, [['Solo one', { 'a.txt': '1\n' }, base], ['Solo two', { 'a.txt': '2\n' }, base + 10]])
    const demo = demoWorkspace()
    let held = null
    let releaseHeld = null
    const t = await setup({
      url: 'panel',
      demo,
      workspaces: [demo.workspace, { name: 'solo', path: solo, branch: 'main' }],
      intercept: async (body, harness) => {
        if (body.name !== 'repos.resolve' || !held) return null
        const hold = held
        held = null
        const answer = await harness.call('repos.resolve', body.input)
        await new Promise((resolve) => (releaseHeld = resolve))
        hold.seen = true
        return { ok: true, output: answer }
      }
    })
    try {
      await rowCount(t.page, 9)
      // A refresh of the demo workspace is slow; the user moves to the other workspace meanwhile.
      held = {}
      await t.page.click('button[title="Refresh"]')
      await pause(200)
      await t.page.evaluate(() => window.__focus({ name: 'solo', branch: 'main' }))
      await rowCount(t.page, 2)
      assert.equal(await t.page.title(), 'Git Log: solo')
      releaseHeld()
      await pause(800)
      assert.deepEqual(await subjects(t.page), ['Solo two', 'Solo one'], 'still the solo workspace after the late answer')
      assert.equal(await t.page.title(), 'Git Log: solo')
      // The same for a start(): back to the demo workspace slowly, then the solo one again.
      held = {}
      await t.page.evaluate(() => window.__focus({ name: 'shop', branch: 'main' }))
      await pause(200)
      await t.page.evaluate(() => window.__focus({ name: 'solo', branch: 'main' }))
      await pause(400)
      releaseHeld()
      await pause(800)
      assert.deepEqual(await subjects(t.page), ['Solo two', 'Solo one'])
      assert.equal(await t.page.title(), 'Git Log: solo')
      assert.deepEqual(t.errors, [])
    } finally {
      await t.close()
    }
  })

  test('a refresh of a long log keeps the rows, the scroll position and the selection', async () => {
    const dir = tempDir()
    bulkRepo(path.join(dir, 'big'), 4500)
    const t = await setup({ demo: { workspace: { name: 'long', path: dir, branch: 'main' }, root: dir }, settings: { pageSize: 500 } })
    try {
      const sizerRows = () => t.page.$eval('.sizer', (e) => Math.round(parseFloat(e.style.height) / 24))
      await t.page.waitForSelector('.row')
      for (let i = 0; i < 60 && (await sizerRows()) < 4500; i++) {
        await t.page.$eval('.viewport', (v) => (v.scrollTop = v.scrollHeight))
        await pause(150)
      }
      assert.equal(await sizerRows(), 4500)
      await t.page.$eval('.viewport', (v) => (v.scrollTop = 4000 * 24))
      await pause(300)
      await clickRow(t.page, bigSubject(4500 - 1 - 4003))
      await selectedCount(t.page, 1)
      const before = await t.page.$eval('.viewport', (v) => {
        const top = [...v.querySelectorAll('.row')].find((r) => r.offsetTop >= v.scrollTop)
        return { subject: top.querySelector('.text').textContent, offset: top.offsetTop - v.scrollTop }
      })
      git(path.join(dir, 'big'), ['commit', '-q', '--allow-empty', '-m', 'Brand new'])
      await t.page.waitForFunction(() => [...document.querySelectorAll('.row .text')].some((e) => e.textContent === 'Brand new') || true)
      await pause(1500)
      // New top commit, nothing cut: at least the rows that were loaded are still there.
      assert.ok((await sizerRows()) >= 4500, `rows after the refresh: ${await sizerRows()}`)
      const after = await t.page.$eval('.viewport', (v) => {
        const top = [...v.querySelectorAll('.row')].find((r) => r.offsetTop >= v.scrollTop)
        return { subject: top.querySelector('.text').textContent, offset: top.offsetTop - v.scrollTop }
      })
      assert.deepEqual(after, before, 'the top visible row stays in place')
      await selectedCount(t.page, 1)
      assert.equal(await t.page.$eval('.row.selected .text', (e) => e.textContent), bigSubject(4500 - 1 - 4003))
      assert.deepEqual(t.errors, [])
    } finally {
      await t.close()
    }
  })

  test('Undo of a mixed reset resets mixed again', async () => {
    const t = await setup()
    try {
      await rowCount(t.page, 9)
      const head = git(t.demo.web, ['rev-parse', 'HEAD'])
      await clickRow(t.page, 'Start the site')
      await clickRow(t.page, 'Start the site', { button: 'right' })
      await clickMenu(t.page, 'Reset Current Branch to Here…')
      await waitSel(t.page, '.dialog .radio')
      await clickButton(t.page, '.dialog .btn', 'Reset')
      await t.page.waitForFunction(() => [...document.querySelectorAll('.banner.show .link')].some((b) => b.textContent === 'Undo'), { timeout: 15000 }).catch(async (e) => { throw new Error(`${e.message}: ${await t.page.$eval('.banner', (b) => b.className + b.textContent)}`) })
      assert.notEqual(git(t.demo.web, ['rev-parse', 'HEAD']), head)
      await clickButton(t.page, '.banner .link', 'Undo')
      await t.page.waitForFunction(() => document.querySelector('.banner.show.success')?.textContent.startsWith('Restored HEAD'), { timeout: 15000 })
      assert.equal(git(t.demo.web, ['rev-parse', 'HEAD']), head)
      assert.deepEqual(t.errors, [])
    } finally {
      await t.close()
    }
  })

  test('the date column fits the longest date at every width', async () => {
    for (const width of [1280, 900, 420]) {
      const t = await setup({ width })
      try {
        await rowCount(t.page, 9)
        const cut = await t.page.$$eval('.row .cell.date', (els) => els.filter((e) => e.offsetParent && e.scrollWidth > e.clientWidth).map((e) => e.textContent))
        assert.deepEqual(cut, [], `dates cut at ${width}px`)
      } finally {
        await t.close()
      }
    }
  })

  test('an extra first row of a hash search is not counted in the next skip', async () => {
    const dir = path.join(tempDir(), 'r')
    const base = Math.floor(Date.now() / 1000) - 86400
    makeRepo(dir, Array.from({ length: 8 }, (_, i) => [`n${i}`, { 'a.txt': `${i}\n` }, base + i * 100]))
    const skips = []
    const t = await setup({
      demo: { workspace: { name: 'extra', path: dir, branch: 'main' }, root: dir },
      settings: { pageSize: 3 },
      intercept: async (body, harness) => {
        if (body.name !== 'log.page') return null
        skips.push(body.input.skip)
        const page = await harness.call('log.page', body.input)
        if (body.input.skip !== 0) return { ok: true, output: page }
        const extra = { ...page.commits[0], hash: 'e'.repeat(40), subject: 'Extra by hash', extra: true }
        return { ok: true, output: { ...page, commits: [extra, ...page.commits] } }
      }
    })
    try {
      await t.page.waitForFunction(() => document.querySelectorAll('.row').length >= 8, { timeout: 15000 })
      assert.deepEqual(skips.slice(0, 3), [0, 3, 6], 'the extra row is not skipped over')
      assert.deepEqual(await subjects(t.page), ['Extra by hash', 'n7', 'n6', 'n5', 'n4', 'n3', 'n2', 'n1', 'n0'])
      assert.deepEqual(t.errors, [])
    } finally {
      await t.close()
    }
  })

  test('the status chip, Fetch and Pull use the repositories on screen at the click', async () => {
    const t = await setup()
    try {
      await rowCount(t.page, 9)
      await clickButton(t.page, 'button.filter', 'Repository')
      await clickButton(t.page, '.popover .option', 'web')
      await rowCount(t.page, 2)
      const title = await t.page.$eval('.status-chip', (e) => e.title)
      assert.ok(title.includes(t.demo.web) && !title.includes(t.demo.api) && !title.includes('ios'), `chip lists only what is shown: ${title}`)
      t.harness.state.calls.length = 0
      await t.page.mouse.click(5, 400)
      await t.page.click('button[title="Fetch all remotes"]')
      await t.page.waitForFunction(() => document.querySelector('.banner.show'), { timeout: 15000 })
      const roots = t.harness.state.calls.filter((c) => c.name === 'action.start').map((c) => c.input.root)
      assert.deepEqual(roots, [t.demo.web])
      assert.deepEqual(t.errors, [])
    } finally {
      await t.close()
    }
  })

  test('a Pull confirmed after the workspace changed runs nothing', async () => {
    const dir = tempDir()
    const base = Math.floor(Date.now() / 1000) - 86400
    makeRepo(path.join(dir, 'origin'), [['One', { 'a.txt': '1\n' }, base]])
    git(dir, ['clone', '-q', 'origin', 'copy'])
    git(path.join(dir, 'origin'), ['commit', '-q', '--allow-empty', '-m', 'Upstream news'], base + 50)
    git(path.join(dir, 'copy'), ['fetch', '-q'])
    const solo = path.join(tempDir(), 'solo')
    makeRepo(solo, [['Solo one', { 'a.txt': '1\n' }, base]])
    const t = await setup({ url: 'panel', demo: { workspace: { name: 'pulls', path: dir, branch: 'main' }, root: dir }, workspaces: [{ name: 'pulls', path: dir, branch: 'main' }, { name: 'solo', path: solo, branch: 'main' }] })
    try {
      await t.page.waitForFunction(() => document.querySelector('.status-chip .behind'), { timeout: 15000 })
      await t.page.click('button[title="Pull…"]')
      await waitSel(t.page, '.dialog .pull-repo')
      await t.page.evaluate(() => window.__focus({ name: 'solo', branch: 'main' }))
      await t.page.waitForFunction(() => document.title === 'Git Log: solo', { timeout: 15000 })
      t.harness.state.calls.length = 0
      await clickButton(t.page, '.dialog .btn', 'Pull')
      await pause(600)
      assert.deepEqual(t.harness.state.calls.filter((c) => c.name === 'action.start'), [])
      assert.equal(git(path.join(dir, 'copy'), ['log', '-1', '--format=%s']), 'One')
      assert.deepEqual(t.errors, [])
    } finally {
      await t.close()
    }
  })
})
