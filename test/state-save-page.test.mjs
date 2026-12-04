// Board saves from the page: it sends the revision it loaded, and explains a refused save.
// Each test opens the built page against its own server with a throwaway HOME.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdtemp, mkdir, writeFile, stat, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { startServerFixture } from './helpers/server-fixture.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const BOARD = { version: 1, revision: 3, projects: [], active: null, settings: { yolo: false, fontSize: 13, defaultAgent: 'claude', theme: 'light' }, presets: [] }
// One project, one workspace and one note: the page draws a canvas. The note's `measured` is saved, so opening saves nothing.
const PROJECT = os.tmpdir()
const NOTE = { id: 'n1', type: 'note', position: { x: 100, y: 100 }, style: { width: 180, height: 150 }, data: { text: 'hi', color: '#fff3a8' }, measured: { width: 180, height: 150 } }
const CANVAS = { ...BOARD, active: PROJECT, projects: [{ path: PROJECT, name: 'proj', activeWs: 'w1', memories: [], openedAt: 1, workspaces: [{ id: 'w1', name: 'Main', nodes: [NOTE], edges: [] }] }] }
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const puts = (b) => b.responses.filter((r) => r.method === 'PUT')
const gets = (b) => b.responses.filter((r) => r.method === 'GET')
const sent = (b) => b.requests.filter((r) => r.method === 'PUT')
const toggle = (b) => b.page.getByRole('button', { name: /^Switch to/ })
let browser

before(async () => {
  const built = await stat(path.join(root, 'dist/index.html')).catch(() => null)
  for (const source of ['src/store.ts', 'src/api.ts'])
    if (!built || built.mtimeMs < (await stat(path.join(root, source))).mtimeMs) throw new Error('run npm run build first')
  browser = await chromium.launch({ headless: true })
})

after(async () => {
  await browser?.close()
})

// A page of the board in its own window, with every /api/state request and response it makes.
async function openPage(context, base) {
  const page = await context.newPage()
  const requests = []
  const responses = []
  const isState = (url) => new URL(url).pathname === '/api/state'
  page.on('request', (request) => {
    if (isState(request.url())) requests.push({ method: request.method(), body: request.postData() })
  })
  page.on('response', (response) => {
    if (isState(response.url())) responses.push({ method: response.request().method(), status: response.status() })
  })
  await page.goto(base)
  await toggle({ page }).waitFor()
  return { page, requests, responses }
}

async function openBoard(saved) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'state-save-page-'))
  const file = path.join(home, '.wheelhouse', 'state.json')
  const bytes = Buffer.from(JSON.stringify(saved))
  let server, context
  const close = async () => {
    await context?.close() // closes its pages
    await server?.stop()
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
  try {
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, bytes)
    server = await startServerFixture({ root, home })
    context = await browser.newContext()
    return { ...(await openPage(context, server.base)), server, context, file, bytes, close }
  } catch (error) {
    await close()
    throw error
  }
}

const putResponse = (b) => b.page.waitForResponse((response) => new URL(response.url()).pathname === '/api/state' && response.request().method() === 'PUT')

test('opening the board does not save it', async () => {
  const b = await openBoard(BOARD)
  try {
    await pause(1000) // past the 400 ms save delay
    assert.equal(gets(b).length, 1)
    assert.deepEqual(puts(b), [])
    assert.ok(readFileSync(b.file).equals(b.bytes))
  } finally { await b.close() }
})

test('edits in a row each save with the revision the last save returned', async () => {
  const b = await openBoard(BOARD)
  try {
    let saved = putResponse(b)
    await toggle(b).click()
    await saved
    saved = putResponse(b)
    await toggle(b).click()
    await saved
    assert.deepEqual(puts(b).map((r) => r.status), [200, 200])
    assert.deepEqual(sent(b).map((r) => JSON.parse(r.body).revision), [3, 4])
    const board = JSON.parse(readFileSync(b.file, 'utf8'))
    assert.equal(board.revision, 5)
    assert.equal(board.settings.theme, 'light')
  } finally { await b.close() }
})

test('a stale save reloads the board and says so', async () => {
  const b = await openBoard(BOARD)
  try {
    // another page saves first: fontSize 15, revision 3
    const other = await b.server.request('PUT', '/api/state', { ...BOARD, settings: { ...BOARD.settings, fontSize: 15 } })
    assert.deepEqual(await other.json(), { ok: true, revision: 4 })
    const kept = readFileSync(b.file)
    await toggle(b).click() // the page turns dark and saves with revision 3
    await b.page.locator('.toast').filter({ hasText: 'This board was changed in another window, so it now shows that version. Your latest changes here were not saved.' }).waitFor()
    await b.page.waitForFunction(() => document.documentElement.dataset.theme === 'light') // light again: the board came from the server
    await pause(1000)
    assert.deepEqual(puts(b).map((r) => r.status), [409]) // the reload is not saved back
    assert.equal(gets(b).length, 2)
    assert.ok(readFileSync(b.file).equals(kept))
    // the next edit saves with the revision the reload took
    const next = putResponse(b)
    await toggle(b).click()
    await next
    assert.deepEqual(puts(b).map((r) => r.status), [409, 200])
    const saved = JSON.parse(readFileSync(b.file, 'utf8'))
    assert.deepEqual([saved.revision, saved.settings.fontSize, saved.settings.theme], [5, 15, 'dark'])
  } finally { await b.close() }
})

// Stands in for the browser hiding or showing the page: Chromium does not hide a headless page on its own.
const setVisibility = (b, state) =>
  b.page.evaluate((state) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
    document.dispatchEvent(new Event('visibilitychange', { bubbles: true }))
  }, state)

test('a stale save while the page is hidden shows its notice once the page is visible again', async () => {
  const b = await openBoard(BOARD)
  try {
    const other = await b.server.request('PUT', '/api/state', { ...BOARD, settings: { ...BOARD.settings, fontSize: 15 } })
    assert.deepEqual(await other.json(), { ok: true, revision: 4 })
    const refused = putResponse(b)
    await toggle(b).click()
    await setVisibility(b, 'hidden') // the user switches away within the 400 ms save delay: the page saves now
    assert.equal((await refused).status(), 409)
    await b.page.waitForFunction(() => document.documentElement.dataset.theme === 'light') // reloaded while hidden
    await pause(3000) // past the 2.6 s a notice stays up
    const notice = b.page.locator('.toast').filter({ hasText: 'This board was changed in another window' })
    assert.equal(await notice.count(), 0)
    await setVisibility(b, 'visible')
    await notice.waitFor()
  } finally { await b.close() }
})

test('an oversize board gets the too-large notice with its size, and is not retried', async () => {
  const b = await openBoard({ ...BOARD, settings: { ...BOARD.settings, note: 'å'.repeat(11 * 1024 * 1024) } }) // 22 MB of UTF-8, 11 M characters
  try {
    // Watched in the page from before the click: the 22 MB upload's events can reach the test after the notice's 2.6 s are up.
    const notice = b.page.waitForFunction(() => [...document.querySelectorAll('.toast')].find((t) => t.checkVisibility() && t.textContent.includes('too large to save'))?.textContent)
    const refused = putResponse(b)
    await toggle(b).click()
    await refused
    assert.equal(await (await notice).jsonValue(), 'Your board is too large to save: it is 22.0 MB. Pasted images make a board this large; remove some and it saves again.')
    await pause(5000) // past the first backoff retry, 2 s, of a failed save
    assert.equal(sent(b).length, 1) // requests, not responses: a retried 22 MB upload may still be in flight
    assert.deepEqual(puts(b).map((r) => r.status), [413])
    assert.ok(readFileSync(b.file).equals(b.bytes))
  } finally { await b.close() }
})

test('a save refused only for a change the server already holds keeps quiet and saves on', async () => {
  const a = await openBoard(BOARD)
  try {
    const b = await openPage(a.context, a.server.base)
    let saved = putResponse(a)
    await toggle(a).click()
    await saved
    assert.deepEqual(puts(a).map((r) => r.status), [200])
    saved = putResponse(b)
    await toggle(b).click() // the same board as A's, at the revision both loaded
    await saved
    assert.deepEqual(puts(b).map((r) => r.status), [409])
    await pause(1000)
    assert.equal(await b.page.locator('.toast').filter({ hasText: 'This board was changed in another window' }).count(), 0)
    saved = putResponse(b)
    await toggle(b).click()
    await saved
    assert.deepEqual(puts(b).map((r) => r.status), [409, 200])
    const last = sent(b).at(-1).body
    assert.equal(JSON.parse(last).revision, 4)
    const board = JSON.parse(readFileSync(a.file, 'utf8'))
    assert.deepEqual(board, { ...JSON.parse(last), revision: 5 })
  } finally { await a.close() }
})

test('a zoom in another window does not cost this page its next edit', async () => {
  const a = await openBoard(CANVAS)
  try {
    const b = await openPage(a.context, a.server.base)
    const zoomed = putResponse(a)
    await a.page.getByTitle('Zoom in').click() // view state only
    assert.equal((await zoomed).status(), 200)
    const refused = putResponse(b)
    await toggle(b).click()
    await refused
    await putResponse(b) // the save again, after the GET
    assert.deepEqual(puts(b).map((r) => r.status), [409, 200])
    assert.equal(await b.page.locator('.toast').filter({ hasText: 'This board was changed in another window' }).count(), 0)
    assert.equal(JSON.parse(readFileSync(a.file, 'utf8')).settings.theme, 'dark')
  } finally { await a.close() }
})

test('a save refused only for another window\'s view saves again without a notice', async () => {
  const b = await openBoard(CANVAS)
  try {
    // another window shows no project, another workspace and its own pan and zoom, and measured the note itself
    const [project] = CANVAS.projects
    const [ws] = project.workspaces
    const view = { ...CANVAS, active: null, projects: [{ ...project, activeWs: 'w2', workspaces: [{ ...ws, viewport: { x: 50, y: 60, zoom: 2 }, nodes: [{ ...NOTE, measured: { width: 200, height: 170 } }] }] }] }
    const other = await b.server.request('PUT', '/api/state', view)
    assert.deepEqual(await other.json(), { ok: true, revision: 4 })
    const refused = putResponse(b)
    await toggle(b).click()
    await refused
    await putResponse(b) // the save again, after the GET
    assert.deepEqual(puts(b).map((r) => r.status), [409, 200])
    assert.equal(await b.page.locator('.toast').filter({ hasText: 'This board was changed in another window' }).count(), 0)
    assert.equal(JSON.parse(sent(b).at(-1).body).revision, 4)
    const board = JSON.parse(readFileSync(b.file, 'utf8'))
    assert.deepEqual([board.settings.theme, board.active, board.projects[0].activeWs], ['dark', PROJECT, 'w1']) // this page's view overwrites the other's
  } finally { await b.close() }
})
