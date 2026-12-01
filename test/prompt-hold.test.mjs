// Proves automatic prompts wait while a console shows a question, and go in once it is answered or gone.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import WebSocket from 'ws'
import { parseAsk } from '../shared/prompts.js'
import { MENU, startBoard } from './helpers/stand-in-agent.mjs'
import { waitForShell } from './helpers/server-readiness.mjs'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const askId = parseAsk(MENU).id

let board, rec

// A lead must be a Claude console: this stand-in records its argv, then stays open like the CLI.
const CLAUDE = `#!/bin/sh
printf '%s\\0' "$@" > "<rec>/$WHEELHOUSE_ID"
exec cat > /dev/null
`

before(async () => {
  board = await startBoard()
  rec = path.join(board.home, 'argv')
  fs.mkdirSync(rec)
  fs.writeFileSync(path.join(board.home, 'stand-in', 'bin', 'claude'), CLAUDE.replace('<rec>', rec), { mode: 0o755 })
})

after(async () => {
  await board?.stop()
})

const show = (id) => board.api('POST', `/api/pty/${id}/input`, { data: 'SHOW_MENU' })
const asked = (id) => board.until(async () => (await board.sessions()).find((s) => s.id === id)?.ask?.id === askId)
const statusOf = async (id) => (await board.sessions()).find((s) => s.id === id)?.status
const prompt = (id, text) => board.api('POST', `/api/pty/${id}/input`, { prompt: text })
const choose = (id) => board.api('POST', `/api/pty/${id}/choose`, { askId, index: 0 })
const close = async (id, ws) => {
  await board.api('DELETE', `/api/pty/${id}`)
  ws.close()
}

async function openShell(id, cwd) {
  const ws = await board.open(id, { agent: 'shell', ...(cwd && { cwd }) })
  await waitForShell({ ws, id, tail: board.tail, assertAlive: board.fixture.assertAlive, diagnostics: board.fixture.diagnostics })
  return ws
}

// The team-tools path a lead was started with, from the --mcp-config its stand-in recorded.
async function teamPath(id) {
  const file = path.join(rec, id)
  assert.ok(await board.until(() => fs.existsSync(file) && fs.readFileSync(file, 'utf8').endsWith('\0'), 15000), `${id} never recorded its arguments`)
  const args = fs.readFileSync(file, 'utf8').slice(0, -1).split('\0')
  return new URL(JSON.parse(args[args.indexOf('--mcp-config') + 1]).mcpServers.wheelhouse.url).pathname
}

// A Claude lead in a folder whose helpers start on a question, with the board's window open.
async function leadInAskingFolder(id) {
  const cwd = path.join(board.home, 'asker')
  fs.mkdirSync(cwd, { recursive: true })
  fs.writeFileSync(path.join(cwd, 'ask-at-start'), '')
  const lead = new WebSocket(`ws://127.0.0.1:${board.fixture.port}/ws/pty?id=${id}&agent=claude&lead=1&cwd=${encodeURIComponent(cwd)}&cols=80&rows=24`, { origin: 'http://localhost:5173' })
  await new Promise((resolve, reject) => {
    lead.on('open', resolve)
    lead.on('error', reject)
  })
  const team = await teamPath(id)
  const rpc = (body) => {
    const waiting = body.method === 'tools/call' && body.params?.name === 'create_helper'
    return board.fixture.request('POST', team, { jsonrpc: '2.0', ...body }, {}, waiting ? 20000 : undefined)
  }
  const mcp = async (method, params) => (await (await rpc({ id: 1, method, params })).json()).result
  assert.equal((await mcp('initialize', { protocolVersion: '2025-06-18' })).serverInfo.name, 'wheelhouse')
  const events = new WebSocket(`ws://127.0.0.1:${board.fixture.port}/ws/events`, { origin: 'http://localhost:5173' })
  const seen = []
  events.on('message', (m) => seen.push(JSON.parse(String(m))))
  await new Promise((r) => events.on('open', r))
  const createHelper = (args) => mcp('tools/call', { name: 'create_helper', arguments: args })
  const helperId = async () => {
    assert.ok(await board.until(() => seen.some((e) => e.type === 'helper')), 'the board was never told of the helper')
    return seen.find((e) => e.type === 'helper').id
  }
  const done = async () => {
    events.close()
    await close(id, lead)
  }
  return { createHelper, helperId, done }
}

test('a prompt waits while a question is on screen and goes in once it is answered', async () => {
  const ws = await board.open('h-route')
  await show('h-route')
  assert.ok(await asked('h-route'), 'the server never saw the question')
  assert.equal((await prompt('h-route', 'HELD_ONE')).status, 200)
  await sleep(1500)
  assert.ok(!board.received('h-route').includes('HELD_ONE'), 'the prompt went in over the question')
  assert.equal(await statusOf('h-route'), 'needs')
  assert.equal((await choose('h-route')).status, 200)
  assert.ok(await board.until(() => board.received('h-route').includes('HELD_ONE\r')), 'the held prompt never went in')
  await close('h-route', ws)
})

test('a hand-off and a loop run wait while the console needs the user', async () => {
  const [from, to] = await Promise.all([openShell('h-from'), board.open('h-to')])
  await board.api('POST', '/api/hook/h-to/Notification', {})
  assert.equal(await statusOf('h-to'), 'needs')
  assert.equal((await board.api('POST', '/api/handoff', { from: 'h-from', to: 'h-to', fromName: 'Maya', toName: 'Otto', mode: 'reply' })).status, 200)
  const loop = await (await board.api('POST', '/api/loops', { instruction: 'LOOP_HELD', trigger: { type: 'schedule', everyMs: 60000 }, target: { ids: ['h-to'] }, stop: {} })).json()
  assert.equal((await board.api('POST', `/api/loops/${loop.id}/run`, {})).status, 200)
  await sleep(1500)
  const early = board.received('h-to')
  assert.ok(!early.includes('just replied'), 'the hand-off went in while the console needed the user')
  assert.ok(!early.includes('LOOP_HELD'), 'the loop went in while the console needed the user')
  assert.equal(await statusOf('h-to'), 'needs')
  await board.api('POST', '/api/hook/h-to/Stop', {})
  assert.ok(await board.until(() => board.received('h-to').includes('just replied') && board.received('h-to').includes('LOOP_HELD')), 'the held prompts never went in')
  await board.api('DELETE', `/api/loops/${loop.id}`)
  await close('h-from', from)
  await close('h-to', to)
})

test("a helper's task waits for the question at its start", { timeout: 30000 }, async () => {
  const lead = await leadInAskingFolder('h-lead-asker')
  const made = lead.createHelper({ name: 'Asker', task: 'HELPER_TASK', agent: 'gemini' })
  const id = await lead.helperId()
  assert.ok(await asked(id), 'the server never saw the question')
  // The helper's own startup wait ends about 2.3 s after its menu.
  await sleep(4000)
  assert.ok(!board.received(id).includes('HELPER_TASK'), 'the task went in over the question')
  assert.equal((await choose(id)).status, 200)
  const result = await made
  assert.ok(!result.isError, result.content[0].text)
  assert.ok(board.received(id).includes('HELPER_TASK'), 'the task never went in')
  await board.api('DELETE', `/api/pty/${id}`)
  await lead.done()
})

test('a console that exits releases a lead waiting on its helper\'s task', { timeout: 30000 }, async () => {
  const lead = await leadInAskingFolder('h-lead-leaver')
  const made = lead.createHelper({ name: 'Leaver', task: 'LEAVER_TASK', agent: 'gemini' })
  const id = await lead.helperId()
  assert.ok(await asked(id), 'the server never saw the question')
  await sleep(4000)
  await board.api('DELETE', `/api/pty/${id}`)
  const result = await made
  assert.ok(result.isError, 'the lead was told the helper got its task')
  assert.match(result.content[0].text, /did not get its task/)
  await lead.done()
})

test('no Return goes in when a question appears between the text and the Return', async () => {
  const ws = await board.open('h-late')
  assert.equal((await prompt('h-late', 'SHOW_MENU now')).status, 200)
  await sleep(2500)
  const got = board.received('h-late')
  assert.ok(got.includes('SHOW_MENU now'), 'the text never went in')
  assert.ok(!got.includes('SHOW_MENU now\r'), 'a Return answered the question that came up')
  await close('h-late', ws)
})

test('a hook-less console keeps showing its question instead of going idle', async () => {
  const ws = await board.open('h-hookless')
  await show('h-hookless')
  assert.ok(await asked('h-hookless'), 'the server never saw the question')
  await show('h-hookless') // the same question redrawn: output arrives while it stands
  await sleep(500)
  assert.equal(await statusOf('h-hookless'), 'needs')
  await sleep(4000)
  assert.equal(await statusOf('h-hookless'), 'needs')
  await close('h-hookless', ws)
})

test('a scheduled loop sends no new round while its last prompt is held', async () => {
  const ws = await board.open('h-loop')
  await show('h-loop')
  assert.ok(await asked('h-loop'), 'the server never saw the question')
  const loop = await (await board.api('POST', '/api/loops', { instruction: 'LOOP_ONCE', trigger: { type: 'schedule', everyMs: 60000 }, target: { ids: ['h-loop'] }, stop: {} })).json()
  assert.equal((await board.api('POST', `/api/loops/${loop.id}/run`, {})).status, 200)
  assert.equal((await board.api('POST', `/api/loops/${loop.id}/run`, {})).status, 200)
  assert.equal((await (await board.api('GET', '/api/loops')).json()).find((l) => l.id === loop.id).runs, 1)
  assert.equal((await choose('h-loop')).status, 200)
  assert.ok(await board.until(() => board.received('h-loop').includes('LOOP_ONCE\r')), 'the held round never went in')
  await sleep(1500)
  assert.equal(board.received('h-loop').split('LOOP_ONCE').length - 1, 1)
  await board.api('DELETE', `/api/loops/${loop.id}`)
  await close('h-loop', ws)
})

test('a held prompt goes in when the question is answered in the console itself', async () => {
  const ws = await board.open('h-self')
  await show('h-self')
  assert.ok(await asked('h-self'), 'the server never saw the question')
  assert.equal((await prompt('h-self', 'SELF_ANSWERED')).status, 200)
  await board.api('POST', '/api/pty/h-self/input', { data: '\r' })
  assert.ok(await board.until(() => board.received('h-self').includes('SELF_ANSWERED\r'), 8000), 'the held prompt never went in')
  await close('h-self', ws)
})

test('a question answered on the board but left on screen does not hold prompts', async () => {
  const ws = await board.open('h-sticky')
  await board.api('POST', '/api/pty/h-sticky/input', { data: 'SHOW_STICKY_MENU' })
  assert.ok(await asked('h-sticky'), 'the server never saw the question')
  assert.equal((await choose('h-sticky')).status, 200)
  assert.equal((await prompt('h-sticky', 'AFTER_STICKY')).status, 200)
  assert.ok(await board.until(() => board.received('h-sticky').includes('AFTER_STICKY\r')), 'the prompt was held by an answered question')
  await close('h-sticky', ws)
})

test('two prompts held behind one question go in one after the other', async () => {
  const ws = await board.open('h-queued')
  await show('h-queued')
  assert.ok(await asked('h-queued'), 'the server never saw the question')
  assert.equal((await prompt('h-queued', 'QUEUED_A')).status, 200)
  assert.equal((await prompt('h-queued', 'QUEUED_B')).status, 200)
  assert.equal((await choose('h-queued')).status, 200)
  assert.ok(await board.until(() => /QUEUED_A\rQUEUED_B\r/.test(board.received('h-queued'))), `the prompts did not go in in turn: ${JSON.stringify(board.received('h-queued'))}`)
  await close('h-queued', ws)
})
