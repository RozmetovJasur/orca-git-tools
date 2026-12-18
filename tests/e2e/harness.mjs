// Serves src/ui in a normal browser with a stand-in for Orca's frame API, answered by the real worker.
// Every repository lives in a temporary folder; the person's git settings and repositories are never used.
//   node tests/e2e/harness.mjs   ->  prints the address of a demo workspace for a look by hand
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import http from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build, transform } from 'esbuild'

const PLUGIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const SRC = path.join(PLUGIN, 'src')

// No global or system git settings, a fixed identity, no prompts: set before the worker starts git.
Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Ada', GIT_AUTHOR_EMAIL: 'ada@example.com', GIT_COMMITTER_NAME: 'Ada', GIT_COMMITTER_EMAIL: 'ada@example.com'
})

/** Runs git in `cwd`; `at` (unix seconds) fixes the dates of a commit. */
export const git = (cwd, args, at) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...(at ? { GIT_AUTHOR_DATE: `${at} +0000`, GIT_COMMITTER_DATE: `${at} +0000` } : {}) } }).trimEnd()

export const write = (root, file, text) => { mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); writeFileSync(path.join(root, file), text) }

/** A new repository at `root` with one commit per entry: [subject, { file: text }, unix seconds]. */
export function makeRepo(root, commits) {
  mkdirSync(root, { recursive: true })
  git(root, ['init', '-q', '-b', 'main'])
  for (const [subject, files, at] of commits) {
    for (const [file, text] of Object.entries(files)) write(root, file, text)
    git(root, ['add', '-A'])
    git(root, ['commit', '-q', '--allow-empty', '-m', subject], at)
  }
  return root
}

/** An empty temporary folder, with its real path (as git prints it). */
export const tempDir = (name = 'git-tools-e2e-') => realpathSync(mkdtempSync(path.join(tmpdir(), name)))

// What Orca installs as window.orca. ?doc= is the text of the file a custom editor shows.
const shim = `<script>
(() => {
  const params = new URLSearchParams(location.search)
  const docText = params.get('doc')
  const hasUndefined = (v) => v === undefined || (v !== null && typeof v === 'object' && Object.values(v).some(hasUndefined))
  const handlers = []
  window.__focus = async (workspace) => {
    await fetch('/__focus', { method: 'POST', body: JSON.stringify(workspace) })
    for (const h of handlers) h({ context: { displayName: workspace.name, branch: workspace.branch ?? 'main', terminals: [] } })
  }
  window.orca = {
    host: { call: async () => null, has: () => false },
    on: (event, handler) => {
      if (event === 'workspace.changed') {
        handlers.push(handler)
        fetch('/__focused').then((r) => r.json()).then((f) => handler({ context: { displayName: f.name, branch: f.branch ?? 'main', terminals: [] } }))
      }
      return { dispose() {} }
    },
    plugin: {
      on: (event, handler) => { const es = new EventSource('/__posts'); es.addEventListener(event, (e) => handler(JSON.parse(e.data))); return { dispose() { es.close() } } },
      request: async (name, input) => {
        // Orca's bridge accepts plain JSON only, at most 1 MiB
        if (input !== undefined && hasUndefined(input)) { const e = new Error('input: Invalid input'); e.code = 'invalid_argument'; throw e }
        // Orca's bridge is no network. Chrome cuts requests when the machine's network changes: ask again,
        // under the same id, so that the worker still gets every request once.
        const body = JSON.stringify({ name, input, id: crypto.randomUUID() })
        const ask = () => fetch('/__request', { method: 'POST', body }).then((r) => r.json())
        const j = await ask().catch(ask).catch(ask)
        if (!j.ok) { const e = new Error(j.error); e.code = 'handler_error'; throw e }
        return j.output
      }
    },
    document: docText === null ? undefined : {
      get: async () => ({ version: 1, readOnly: false, content: { kind: 'text', text: docText } }),
      onDidChange: () => ({ dispose() {} })
    }
  }
})()
</script>`

const body = async (req) => { let s = ''; for await (const chunk of req) s += chunk; return s }
const CAP = 1024 * 1024

/**
 * Starts the harness. `workspaces` is what Orca lists ([{ name, path, branch? }]); the first one is focused.
 * Returned `state.editorOpens` collects editor.open calls, `state.delays[request]` slows a request down (ms),
 * `state.calls` lists every request the page made ({ name, input }).
 */
export async function startHarness({ workspaces, port = 0 }) {
  const handlers = new Map()
  const commands = new Map()
  const state = { workspaces, focused: workspaces[0], editorOpens: [], pages: new Set(), logs: [], delays: {}, calls: [], settings: {} }
  const list = () => state.workspaces.map((w) => ({ id: `ws-${w.name}`, kind: 'worktree', name: w.name, project: w.name, path: w.path, branch: w.branch ?? 'main', hostId: 'local' }))
  const orca = {
    panels: {
      handle: (name, fn) => handlers.set(name, fn),
      post: (event, data) => { for (const r of state.pages) r.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`) }
    },
    commands: { register: (id, fn) => { commands.set(id, fn); return { dispose() {} } } },
    settings: { get: async (key) => state.settings[key] ?? null },
    log: (m) => state.logs.push(m),
    host: {
      call: async (method, params) => {
        if (method === 'workspace.readContext') return state.focused ? { displayName: state.focused.name, branch: state.focused.branch ?? 'main', terminals: [] } : null
        if (method === 'workspace.list') return { workspaces: list(), truncated: false }
        if (method === 'editor.open') {
          if (path.isAbsolute(params.path) || params.path.split('/').includes('..')) throw new Error('path must be relative and inside the workspace')
          state.editorOpens.push(params)
          return { opened: true }
        }
        throw new Error(`unsupported ${method}`)
      }
    }
  }
  const out = tempDir('git-tools-worker-')
  const bundle = path.join(out, 'worker.mjs')
  await build({ entryPoints: [path.join(SRC, 'worker/main.ts')], outfile: bundle, bundle: true, platform: 'node', format: 'esm', target: 'node20', logLevel: 'error' })
  const worker = await import(pathToFileURL(bundle).href)
  worker.default(orca)

  async function call(name, input) {
    const fn = handlers.get(name)
    if (!fn) throw new Error(`unknown_method ${name}`)
    const output = await fn(input, { panel: { id: 'log' }, signal: new AbortController().signal })
    if (JSON.stringify(output ?? null).length > CAP) throw new Error('the response is larger than Orca accepts')
    return output
  }

  const answers = new Map()
  const server = http.createServer(async (req, res) => {
    const json = (value) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value))
    try {
      const url = new URL(req.url, 'http://x')
      if (url.pathname === '/__focus') { state.focused = JSON.parse(await body(req)); return json({}) }
      if (url.pathname === '/__focused') return json(state.focused)
      if (url.pathname === '/__posts') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' }).write(': hello\n\n')
        state.pages.add(res)
        return void req.on('close', () => state.pages.delete(res))
      }
      if (url.pathname === '/__request') {
        const { name, input, id } = JSON.parse(await body(req))
        if (!answers.has(id)) {
          state.calls.push({ name, input })
          answers.set(id, (async () => {
            if (state.delays[name]) await new Promise((r) => setTimeout(r, state.delays[name]))
            try { return { ok: true, output: (await call(name, input)) ?? null } } catch (e) { return { ok: false, error: e.message } }
          })())
        }
        return json(await answers.get(id))
      }
      const file = path.join(SRC, path.normalize(url.pathname))
      if (!file.startsWith(SRC + path.sep)) return res.writeHead(403).end()
      const text = await readFile(file, 'utf8')
      if (file.endsWith('.html')) return res.writeHead(200, { 'content-type': 'text/html' }).end(text.replace('<script type="module"', `${shim}\n<script type="module"`))
      if (file.endsWith('.ts')) return res.writeHead(200, { 'content-type': 'text/javascript' }).end((await transform(text, { loader: 'ts', target: 'chrome120', sourcemap: 'inline', sourcefile: url.pathname })).code)
      res.writeHead(200, { 'content-type': file.endsWith('.css') ? 'text/css' : 'text/plain' }).end(text)
    } catch (e) {
      res.writeHead(e.code === 'ENOENT' ? 404 : 500).end(String(e.message))
    }
  })
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${server.address().port}`
  return {
    url, state, call, commands,
    /** Address of a page: 'panel', 'commit', 'editor' or 'diff'; `doc` is the object a custom editor's file holds. */
    page: (name, doc) => `${url}/ui/${name}.html${doc ? `?doc=${encodeURIComponent(JSON.stringify(doc))}` : ''}`,
    /** Runs an action and waits for its end, as the pages do. */
    run: async (root, action, expect) => {
      const { head } = await call('repo.refs', { root })
      const { jobId } = await call('action.start', { root, action, expect: expect ?? head })
      for (;;) {
        const s = await call('job.wait', { jobId, waitMs: 5000 })
        if (s.state === 'running') continue
        if (s.state !== 'done') throw new Error(s.error ?? s.state)
        return s.result
      }
    },
    close: async () => {
      for (const r of state.pages) r.end()
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
      await worker.deactivate?.()
      rmSync(out, { recursive: true, force: true })
    }
  }
}

/** A workspace folder that is a repository itself and holds three more, with uncommitted changes. */
export function demoWorkspace() {
  const root = path.join(tempDir(), 'shop')
  const t = Math.floor(Date.now() / 1000) - 9 * 86400
  makeRepo(root, [['Add project notes', { 'README.md': '# Shop\n', '.gitignore': 'api/\nweb/\nmobile/\n' }, t], ['Describe the setup', { 'README.md': '# Shop\n\nSetup steps.\n' }, t + 86400 * 5]])
  const api = makeRepo(path.join(root, 'api'), [['Start the API', { 'src/server.js': 'start()\n', 'src/old name.js': 'a\nb\nc\nd\n' }, t + 1000], ['Add orders', { 'src/orders.js': 'const list = []\nexport default list\n' }, t + 86400 * 2], ['Add payments', { 'src/payments.js': 'pay()\n' }, t + 86400 * 6]])
  git(api, ['checkout', '-q', '-b', 'feature/refunds'])
  write(api, 'src/refunds.js', 'refund()\n'); git(api, ['add', '-A']); git(api, ['commit', '-qm', 'Add refunds'], t + 86400 * 7)
  git(api, ['checkout', '-q', 'main'])
  const web = makeRepo(path.join(root, 'web'), [['Start the site', { 'index.html': '<h1>Shop</h1>\n' }, t + 2000], ['Show the cart', { 'cart.html': '<p>Cart</p>\n' }, t + 86400 * 3]])
  const mobile = makeRepo(path.join(root, 'mobile/ios'), [['Start the app', { 'App.swift': 'struct App {}\n' }, t + 86400 * 4]])
  write(api, 'src/orders.js', 'const list = [1]\nexport default list\n')
  write(api, 'src/new file.js', 'fresh()\n')
  write(web, 'index.html', '<h1>Shop!</h1>\n')
  return { workspace: { name: 'shop', path: root, branch: 'main' }, root, api, web, mobile }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const demo = demoWorkspace()
  const h = await startHarness({ workspaces: [demo.workspace], port: Number(process.env.PORT ?? 0) })
  console.log(JSON.stringify({ log: h.page('editor', { workspaceId: 'ws-shop', path: demo.root }), panel: h.page('panel'), commit: h.page('commit'), workspace: demo.root }))
}
