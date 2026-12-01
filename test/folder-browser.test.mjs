// The folder picker's open button, in the browser build: it opens the path typed in the field.
// Each test opens the built page against its own server with a throwaway HOME, and answers /api/ls from synthetic folders.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, stat, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { startServerFixture } from './helpers/server-fixture.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
// The ls route's shape, server/index.mjs: 200 with the path as given, otherwise 400.
const FOLDERS = {
  '/synthetic': { path: '/synthetic', parent: '/', home: '/synthetic', dirs: ['notes', 'project'], isRepo: false },
  '/synthetic/project': { path: '/synthetic/project', parent: '/synthetic', home: '/synthetic', dirs: [], isRepo: false },
  '/synthetic/notes': { path: '/synthetic/notes', parent: '/synthetic', home: '/synthetic', dirs: [], isRepo: false },
}
// No project, so the home page shows the picker.
const EMPTY = { version: 1, revision: 3, projects: [], active: null, settings: { yolo: false, fontSize: 13, defaultAgent: 'claude', theme: 'light' }, presets: [] }
const PROJECT = { ...EMPTY, active: '/synthetic/project', projects: [{ path: '/synthetic/project', name: 'project', activeWs: 'w1', memories: [], openedAt: 1, workspaces: [{ id: 'w1', name: 'Main', nodes: [], edges: [] }] }] }
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
let browser

before(async () => {
  const built = await stat(path.join(root, 'dist/index.html')).catch(() => null)
  for (const source of ['src/store.ts', 'src/api.ts', 'src/App.tsx', 'src/components/Home.tsx', 'src/components/ContextPanel.tsx'])
    if (!built || built.mtimeMs < (await stat(path.join(root, source))).mtimeMs) throw new Error('run npm run build first')
  browser = await chromium.launch({ headless: true })
})

after(async () => {
  await browser?.close()
})

// The board's page, with every board it saves parsed in `saves`.
async function openApp(board) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'folder-browser-'))
  const file = path.join(home, '.wheelhouse', 'state.json')
  let server, context
  const close = async () => {
    await context?.close() // closes its pages
    await server?.stop()
    // retries: a detached codex app-server the server started can still write <home>/.codex after it stops
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
  try {
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, JSON.stringify(board))
    server = await startServerFixture({ root, home })
    context = await browser.newContext()
    await context.route((url) => url.pathname === '/api/ls', (route) => {
      const asked = new URL(route.request().url()).searchParams.get('path') ?? '/synthetic'
      if (Object.hasOwn(FOLDERS, asked)) return route.fulfill({ status: 200, json: FOLDERS[asked] })
      return route.fulfill({ status: 400, json: { error: 'not a directory' } })
    })
    const page = await context.newPage()
    const saves = []
    page.on('request', (request) => {
      if (isSave(request)) saves.push(JSON.parse(request.postData()))
    })
    await page.goto(server.base)
    return { page, saves, close }
  } catch (error) {
    await close()
    throw error
  }
}

const isSave = (request) => new URL(request.url()).pathname === '/api/state' && request.method() === 'PUT'
const saved = (page, match) => page.waitForRequest((request) => isSave(request) && match(JSON.parse(request.postData())))
const field = (page) => page.locator('.browser-head input.field')
const listed = (page, name) => page.locator('.browser-list').getByRole('button', { name, exact: true })
const notice = (page) => page.locator('.toast').filter({ hasText: 'Not a folder' })

// The home page's picker, once it has listed /synthetic.
async function homePicker(page) {
  await listed(page, 'project').waitFor()
}

// The Connect picker under Context › Folders, once it has listed /synthetic.
async function connectPicker(page) {
  await page.getByRole('button', { name: 'Context', exact: true }).click()
  await page.getByRole('button', { name: /^Folders/ }).click()
  await page.getByRole('button', { name: 'Connect a folder' }).click()
  await listed(page, 'notes').waitFor()
}

test('Open here opens the typed folder without pressing Enter', async () => {
  const app = await openApp(EMPTY)
  try {
    await homePicker(app.page)
    const opened = saved(app.page, (b) => b.active === '/synthetic/project' && b.projects.some((p) => p.path === '/synthetic/project'))
    await field(app.page).fill('/synthetic/project')
    await app.page.getByRole('button', { name: 'Open here' }).click()
    await opened
    assert.ok(!app.saves.some((b) => b.projects.some((p) => p.path === '/synthetic')))
  } finally { await app.close() }
})

test('Connect connects the typed folder without pressing Enter', async () => {
  const app = await openApp(PROJECT)
  try {
    await connectPicker(app.page)
    const connected = saved(app.page, (b) => JSON.stringify(b.projects.find((p) => p.path === '/synthetic/project')?.folders) === '["/synthetic/notes"]')
    await field(app.page).fill('/synthetic/notes')
    await app.page.getByRole('button', { name: 'Connect', exact: true }).click()
    await connected
  } finally { await app.close() }
})

test('Open here with a typed path that is not a folder opens nothing and says Not a folder', async () => {
  // absent; relative, naming a real subfolder of /synthetic; and a leading space, which trimming would open
  for (const typed of ['/synthetic/missing', 'project', ' /synthetic/project']) {
    const app = await openApp(EMPTY)
    try {
      await homePicker(app.page)
      await field(app.page).fill(typed)
      await app.page.getByRole('button', { name: 'Open here' }).click()
      await notice(app.page).waitFor()
      await pause(1000) // past the 400 ms save delay
      assert.ok(await app.page.getByRole('heading', { name: 'One board for your agents.' }).isVisible(), typed)
      assert.ok(!app.saves.some((b) => b.projects.length), typed)
    } finally { await app.close() }
  }
})

test('Connect with a typed path that is not a folder connects nothing and says Not a folder', async () => {
  for (const typed of ['/synthetic/missing', 'notes', ' /synthetic/notes']) {
    const app = await openApp(PROJECT)
    try {
      await connectPicker(app.page)
      await field(app.page).fill(typed)
      await app.page.getByRole('button', { name: 'Connect', exact: true }).click()
      await notice(app.page).waitFor()
      await pause(1000) // past the 400 ms save delay
      assert.ok(!app.saves.some((b) => b.projects.some((p) => p.folders?.length)), typed)
    } finally { await app.close() }
  }
})

test('Open here with the field unchanged opens the listed folder', async () => {
  const app = await openApp(EMPTY)
  try {
    await homePicker(app.page)
    const opened = saved(app.page, (b) => b.active === '/synthetic')
    await app.page.getByRole('button', { name: 'Open here' }).click()
    await opened
  } finally { await app.close() }
})

test('Open here with an empty or blank field opens nothing and says Not a folder', async () => {
  for (const typed of ['', '   ']) {
    const app = await openApp(EMPTY)
    try {
      await homePicker(app.page)
      await field(app.page).fill(typed)
      await app.page.getByRole('button', { name: 'Open here' }).click()
      await notice(app.page).waitFor()
      await pause(1000) // past the 400 ms save delay
      assert.ok(!app.saves.some((b) => b.projects.length), JSON.stringify(typed))
    } finally { await app.close() }
  }
})

test('Open here after clicking a listed subfolder opens that subfolder', async () => {
  const app = await openApp(EMPTY)
  try {
    await homePicker(app.page)
    await listed(app.page, 'project').click()
    await app.page.waitForFunction(() => document.querySelector('.browser-head input.field')?.value === '/synthetic/project')
    const opened = saved(app.page, (b) => b.active === '/synthetic/project')
    await app.page.getByRole('button', { name: 'Open here' }).click()
    await opened
  } finally { await app.close() }
})
