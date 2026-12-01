import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'vite'
import react from '@vitejs/plugin-react'
import { chromium } from 'playwright'
import { fileURLToPath } from 'node:url'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'

const root = fileURLToPath(new URL('..', import.meta.url))
let server, browser, context, page, cacheDir, origin
// Cold loads wait on Vite's dependency bundling and first transforms: terminal-zoom.test.mjs timed
// them under load and keeps 30 s for every navigation.
const coldLoadTimeout = 30_000

async function closeFixture() {
  try { await context?.close() }
  finally {
    try { await browser?.close() }
    finally {
      try { await server?.close() }
      finally { if (cacheDir) await rm(cacheDir, { recursive: true, force: true }) }
    }
  }
}

before(async () => {
  try {
    // Vite deletes and renames its deps cache while optimizing; a shared one breaks a concurrent run's lazy imports.
    cacheDir = await mkdtemp(join(root, 'node_modules/.vite-agent-menu-'))
    server = await createServer({ root, cacheDir, configFile: false, plugins: [react()], server: { host: '127.0.0.1', port: 0 }, logLevel: 'error' })
    await server.listen()
    origin = `http://127.0.0.1:${server.httpServer.address().port}`
    browser = await chromium.launch({ headless: true })
    context = await browser.newContext({ viewport: { width: 1280, height: 720 } })
    page = await context.newPage()
  } catch (error) {
    await closeFixture()
    throw error
  }
})
after(closeFixture)

const load = async () => {
  await page.goto(origin + '/test/fixtures/agent-menu/', { timeout: coldLoadTimeout })
  await page.waitForFunction(() => window.agentMenuFixture?.ready())
}
const menu = () => page.locator('[data-id="a"] .menu', { hasText: 'Switch agent' })
const openMenu = async () => {
  await page.click('[data-id="a"] .agent-switch')
  await menu().waitFor({ state: 'visible' })
}
const closed = () => menu().waitFor({ state: 'detached', timeout: 2_000 })
const state = () => page.evaluate(() => {
  const fixture = window.agentMenuFixture
  return { a: fixture.node('a'), restarts: fixture.restarts(), fetches: fixture.fetches() }
})
const unchanged = { a: { agent: 'shell', profile: null, epoch: 0 }, restarts: [], fetches: [] }
const centre = async selector => {
  const box = await page.locator(selector).boundingBox()
  return [box.x + box.width / 2, box.y + box.height / 2]
}
const pointerDown = async (x, y) => {
  await page.mouse.move(x, y)
  await page.mouse.down()
  await closed()
  assert.deepEqual(await state(), unchanged)
  await page.mouse.up()
}
const twoFrames = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
const pageErrors = () => {
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  return errors
}

test('Escape closes the Switch agent menu and leaves the agent unchanged', async () => {
  const errors = pageErrors()
  await load()
  await openMenu()
  await page.keyboard.press('Escape')
  await closed()
  assert.deepEqual(await state(), unchanged)
  assert.deepEqual(errors, [])
})

test('a pointer-down on the board or on another card closes the Switch agent menu without a switch or restart', async () => {
  const errors = pageErrors()
  await load()
  await openMenu()
  await pointerDown(900, 600)
  await openMenu()
  await pointerDown(...await centre('[data-id="b"] .console-head .name'))
  await openMenu()
  await pointerDown(...await centre('[data-id="p"] iframe'))
  await openMenu()
  await pointerDown(...await centre('[data-id="b"] .agent-switch'))
  await openMenu()
  await pointerDown(...await centre('[data-id="b"] .size-chip'))
  assert.deepEqual(errors, [])
})

test('a wheel over the board closes the Switch agent menu without a switch', async () => {
  const errors = pageErrors()
  await load()
  await openMenu()
  await page.mouse.move(900, 600)
  await page.mouse.wheel(0, 100)
  await closed()
  assert.deepEqual(await state(), unchanged)
  assert.deepEqual(errors, [])
})

test('the Switch agent toggle closes the menu it opened', async () => {
  const errors = pageErrors()
  await load()
  await openMenu()
  await page.click('[data-id="a"] .agent-switch')
  await closed()
  assert.deepEqual(await state(), unchanged)
  assert.deepEqual(errors, [])
})

test('a pointer-down or wheel inside the Switch agent menu keeps it open', async () => {
  const errors = pageErrors()
  await load()
  await openMenu()
  await page.mouse.move(...await centre('[data-id="a"] .menu .menu-title'))
  await page.mouse.down()
  await page.mouse.up()
  await twoFrames()
  assert.equal(await menu().count(), 1)
  await page.mouse.move(...await centre('[data-id="a"] .menu'))
  await page.mouse.wheel(0, 200)
  await twoFrames()
  assert.equal(await menu().count(), 1)
  assert.deepEqual(await state(), unchanged)
  assert.deepEqual(errors, [])
})

test('a Switch agent entry still switches the agent and restarts the console', async () => {
  const errors = pageErrors()
  await load()
  await openMenu()
  await page.locator('[data-id="a"] .menu .menu-item', { hasText: 'Codex' }).click()
  await closed()
  assert.deepEqual(await state(), { a: { agent: 'codex', profile: null, epoch: 0 }, restarts: ['a'], fetches: [] })
  assert.deepEqual(errors, [])
})
