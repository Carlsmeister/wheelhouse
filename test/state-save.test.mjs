// Board saves: a page that loaded an older board must not save over a newer one.
// Starts its own server on another port with a throwaway HOME, so real state is never touched.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { startServerFixture } from './helpers/server-fixture.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'vibeboard-test-'))
const STATE = path.join(HOME, '.wheelhouse', 'state.json')
let fixture

const api = (method, url, body, headers = {}, ms) =>
  fixture.request(method, url, body, headers, ms)
// Tests run in order and share the board, so each reads the current revision first.
const rev = async () => (await (await api('GET', '/api/state')).json()).revision ?? 0
const board = { version: 1, projects: [], active: null, settings: { fontSize: 13 }, presets: [] }

before(async () => {
  fixture = await startServerFixture({ root: ROOT, home: HOME })
})

after(async () => {
  // The server writes to HOME until it is gone: removing it earlier races it.
  if (!fixture) return // Startup failure reports its cleanup; retain HOME for diagnostics.
  await fixture.stop()
  fs.rmSync(HOME, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

test('an accepted save returns the new revision, and GET returns it too', async () => {
  const r = await rev()
  const res = await api('PUT', '/api/state', { ...board, revision: r })
  assert.equal(res.status, 200)
  assert.deepEqual(await res.json(), { ok: true, revision: r + 1 })
  const { revision, ...saved } = await (await api('GET', '/api/state')).json()
  assert.equal(revision, r + 1)
  assert.deepEqual(saved, board)
})

test('a save with an older revision gets 409 and leaves state.json byte-identical', async () => {
  const r = await rev()
  assert.equal((await api('PUT', '/api/state', { ...board, revision: r })).status, 200)
  const before = fs.readFileSync(STATE)
  const res = await api('PUT', '/api/state', { ...board, settings: { fontSize: 99 }, revision: r })
  assert.equal(res.status, 409)
  assert.deepEqual(await res.json(), { error: 'the board changed since this page loaded it' })
  assert.ok(fs.readFileSync(STATE).equals(before))
})

test('a save whose body is not a JSON object gets 400 and leaves state.json byte-identical', async () => {
  await api('PUT', '/api/state', board)
  const before = fs.readFileSync(STATE)
  for (const body of ['[]', 'null', '"board"', '5']) {
    const res = await api('PUT', '/api/state', body)
    assert.deepEqual([res.status, await res.json()], [400, { error: 'the board must be a JSON object' }], body)
  }
  assert.ok(fs.readFileSync(STATE).equals(before))
})

test('a save without a valid revision is accepted and bumps the revision', async () => {
  const r = await rev()
  const res = await api('PUT', '/api/state', board)
  assert.deepEqual([res.status, await res.json()], [200, { ok: true, revision: r + 1 }])
  for (const revision of ['3', -1, 1.5]) {
    const r = await rev()
    const res = await api('PUT', '/api/state', { ...board, revision })
    assert.deepEqual([res.status, await res.json()], [200, { ok: true, revision: r + 1 }], String(revision))
  }
})

test('a save holding a newer revision than the file is accepted above it', async () => {
  const r = await rev()
  assert.deepEqual(await (await api('PUT', '/api/state', { ...board, revision: r + 10 })).json(), { ok: true, revision: r + 11 })
  assert.equal((await api('PUT', '/api/state', { ...board, revision: r + 10 })).status, 409)
})

test('a save above the 20 MB limit gets 413 naming the limit and leaves state.json byte-identical', async () => {
  await api('PUT', '/api/state', board)
  const before = fs.readFileSync(STATE)
  const res = await api('PUT', '/api/state', 'x'.repeat(20 * 1024 * 1024 + 1), {}, 30000)
  assert.equal(res.status, 413)
  assert.deepEqual(await res.json(), { error: 'request body is larger than the 20 MB limit' })
  assert.ok(fs.readFileSync(STATE).equals(before))
})

// POST /api/pty/<id>/<action> is left out: it reads its body only for a live console, through the same readBody and shared catch.
// So is /mcp/<id>/<secret>, read only for a live lead holding its secret: test/lead-tools.test.mjs checks its limit.
const ROUTES = [
  ['/api/hook/x/Stop', '1 MB'], ['/api/handoff', '64 KB'], ['/api/reveal', '64 KB'],
  ['/api/scan', '64 KB'], ['/api/diagram', '64 KB'], ['/api/docs', '64 KB'], ['/api/plan', '512 KB'],
  ['/api/git/x', '256 KB'], ['/api/files/write', '2 MB'], ['/api/visible', '256 KB'], ['/api/loops', '1 MB'],
]
test('every route that reads a body without a live console answers 413 above its own limit', async () => {
  for (const [url, limit] of ROUTES) {
    const [n, unit] = limit.split(' ')
    const res = await api('POST', url, 'x'.repeat(n * (unit === 'MB' ? 1024 * 1024 : 1024) + 1), {}, 30000)
    assert.deepEqual([res.status, await res.json()], [413, { error: `request body is larger than the ${limit} limit` }], url)
  }
})

// Last: it replaces the fixture.
test('the revision survives a server restart', async () => {
  await api('PUT', '/api/state', board)
  const r = await rev()
  assert.ok(r >= 1)
  await fixture.stop()
  fixture = await startServerFixture({ root: ROOT, home: HOME })
  assert.equal(await rev(), r)
  assert.equal((await api('PUT', '/api/state', { ...board, revision: r - 1 })).status, 409)
})
