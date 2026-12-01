import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, stat, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { BOARD_VERSION } from '../src/boardfile.ts'
import { startServerFixture } from './helpers/server-fixture.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const MESSAGE = 'saved by a newer Wheelhouse'
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
let browser

function board(version) {
  return { version, projects: [], active: null, settings: { yolo: false, fontSize: 13, defaultAgent: 'claude' }, presets: [], later: { kept: true } }
}

before(async () => {
  const built = await stat(path.join(root, 'dist/index.html')).catch(() => null)
  for (const source of ['src/store.ts', 'src/App.tsx', 'src/boardfile.ts'])
    if (!built || built.mtimeMs < (await stat(path.join(root, source))).mtimeMs) throw new Error('run npm run build first')
  browser = await chromium.launch({ headless: true })
})

after(async () => {
  await browser?.close()
})

async function openBoard(saved) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'newer-board-'))
  const file = path.join(home, '.wheelhouse', 'state.json')
  const bytes = Buffer.from(JSON.stringify(saved, null, 2))
  let server, context, page
  const close = async () => {
    if (page && !page.isClosed()) await page.close()
    await context?.close()
    await server?.stop()
    await rm(home, { recursive: true, force: true })
  }
  try {
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, bytes)
    server = await startServerFixture({ root, home })
    context = await browser.newContext()
    page = await context.newPage()
    const requests = []
    page.on('request', (request) => {
      const { pathname } = new URL(request.url())
      if (pathname === '/api/state') requests.push({ method: request.method(), pathname })
    })
    const loaded = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/state' && response.request().method() === 'GET')
    await page.goto(server.base)
    await loaded
    return { page, file, bytes, requests, close }
  } catch (error) {
    await close()
    throw error
  }
}

test('a board from a newer build is never saved back', async () => {
  const b = await openBoard(board(BOARD_VERSION + 1))
  try {
    const puts = () => b.requests.filter((r) => r.method === 'PUT')
    await pause(1000) // past the 400 ms save delay
    assert.deepEqual(puts(), [], 'saved after the delay')
    await b.page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' })
      document.dispatchEvent(new Event('visibilitychange', { bubbles: true }))
    })
    await pause(500)
    assert.deepEqual(puts(), [], 'saved when hidden')
    const closed = b.page.waitForEvent('close')
    await b.page.close({ runBeforeUnload: true }) // runs pagehide
    await closed
    await pause(1000)
    assert.deepEqual(puts(), [], 'saved when closed')
    assert.ok((await readFile(b.file)).equals(b.bytes), 'state.json changed')
  } finally { await b.close() }
})

test('a board from a newer build shows a message that stays', async () => {
  const b = await openBoard(board(BOARD_VERSION + 1))
  try {
    const message = b.page.getByRole('alert').filter({ hasText: MESSAGE })
    await message.waitFor({ state: 'visible', timeout: 15000 })
    await pause(3000) // longer than a toast's 2.6 s
    assert.equal(await message.isVisible(), true)
  } finally { await b.close() }
})

test('a refused board is read once, not retried', async () => {
  const b = await openBoard(board(BOARD_VERSION + 1))
  try {
    await pause(2500) // two retries' worth at the load's 1 s
    assert.deepEqual(b.requests.filter((r) => r.method === 'GET'), [{ method: 'GET', pathname: '/api/state' }])
  } finally { await b.close() }
})

test("a board at this build's version loads, and closing the page saves it", async () => {
  const b = await openBoard(board(BOARD_VERSION))
  try {
    // Home shows only once the store is ready, and the newer-board message only before it.
    await b.page.locator('#root h1').filter({ hasText: 'One board for your agents.' }).waitFor({ timeout: 15000 })
    // A load alone saves nothing, so an edit leaves the pending save the close must send.
    await b.page.getByRole('button', { name: /^Switch to/ }).click()
    assert.ok((await readFile(b.file)).equals(b.bytes), 'the 400 ms save ran before the close: the close path went untested')
    const closed = b.page.waitForEvent('close')
    await b.page.close({ runBeforeUnload: true }) // leaving sends the edit's pending save, unless the 400 ms timer already did
    await closed
    await pause(1000)
    assert.equal((await readFile(b.file)).equals(b.bytes), false, 'no save reached state.json')
  } finally { await b.close() }
})
