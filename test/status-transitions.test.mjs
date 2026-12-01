// Proves Needs you stands while its question waits: later output, the idle timer, tool hooks and the
// idle notice leave it, and only an answer, the board's Stop or a new prompt moves the console on.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import WebSocket from 'ws'
import { startBoard } from './helpers/stand-in-agent.mjs'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let board
let events
const seen = []

before(async () => {
  board = await startBoard({ standIns: ['gemini', 'claude'] })
  events = new WebSocket(`ws://127.0.0.1:${board.fixture.port}/ws/events`, { origin: 'http://localhost:5173' })
  events.on('message', (m) => seen.push(JSON.parse(String(m))))
  await new Promise((r) => events.on('open', r))
})

after(async () => {
  events?.close()
  await board?.stop()
})

// Payloads as the Claude Code hooks reference gives them.
const PERMISSION = { notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash' }
const IDLE_NOTICE = { notification_type: 'idle_prompt', message: 'Claude is waiting for your input' }
const AUTH = { notification_type: 'auth_success', message: 'Authentication successful' }
const TOOL = { tool_name: 'Bash', tool_input: { command: 'ls' }, tool_use_id: 'toolu_1' }

const sessionOf = async (id) => (await board.sessions()).find((s) => s.id === id)
const statusOf = async (id) => (await sessionOf(id))?.status
const hook = (id, event, payload = {}) => board.api('POST', `/api/hook/${id}/${event}`, payload)
const data = (id, d) => board.api('POST', `/api/pty/${id}/input`, { data: d })

// A key counts as delivered once the stand-in has recorded it.
async function key(id, ws, d) {
  const had = board.received(id).length
  ws.send(JSON.stringify({ t: 'i', d }))
  assert.ok(await board.until(() => board.received(id).slice(had).includes(d), 5000), `the key ${JSON.stringify(d)} never arrived`)
}

async function claudeAtNeeds(id) {
  const ws = await board.open(id, { agent: 'claude' })
  await hook(id, 'Notification', PERMISSION)
  assert.equal(await statusOf(id), 'needs')
  return ws
}

async function close(id, ws) {
  await board.api('DELETE', `/api/pty/${id}`)
  ws.close()
}

test('Needs you from a Claude permission notice survives tool hooks and the idle notice', { timeout: 30000 }, async () => {
  const ws = await claudeAtNeeds('c-tools')
  const { statusAt } = await sessionOf('c-tools')
  await hook('c-tools', 'PreToolUse', TOOL)
  await hook('c-tools', 'PostToolUse', TOOL)
  await hook('c-tools', 'Notification', IDLE_NOTICE)
  const s = await sessionOf('c-tools')
  assert.equal(s.status, 'needs')
  assert.equal(s.statusAt, statusAt)
  await close('c-tools', ws)
})

test("a digit typed in the terminal answers Claude's question and its next tool hook sets Working", { timeout: 30000 }, async () => {
  const ws = await claudeAtNeeds('c-digit')
  await key('c-digit', ws, '1')
  await hook('c-digit', 'PreToolUse', TOOL)
  assert.equal(await statusOf('c-digit'), 'working')
  await close('c-digit', ws)
})

test("an arrow key, a paste or a letter leaves Claude's question waiting through later hooks", { timeout: 30000 }, async () => {
  const ws = await claudeAtNeeds('c-keys')
  for (const d of ['\x1b[B', '\x1b[200~a\rb\x1b[201~', 'x']) await key('c-keys', ws, d)
  await hook('c-keys', 'PreToolUse', TOOL)
  assert.equal(await statusOf('c-keys'), 'needs')
  await close('c-keys', ws)
})

test('a second question after an answered one holds through later hooks', { timeout: 30000 }, async () => {
  const ws = await claudeAtNeeds('c-second')
  await key('c-second', ws, '1')
  await hook('c-second', 'Notification', PERMISSION)
  await hook('c-second', 'PostToolUse', TOOL)
  assert.equal(await statusOf('c-second'), 'needs')
  await close('c-second', ws)
})

test("the board's Stop answers Claude's question and sets Ready", { timeout: 30000 }, async () => {
  const ws = await claudeAtNeeds('c-stop')
  assert.equal((await board.api('POST', '/api/pty/c-stop/stop')).status, 200)
  assert.equal(await statusOf('c-stop'), 'idle')
  await hook('c-stop', 'PreToolUse', TOOL)
  assert.equal(await statusOf('c-stop'), 'working')
  await close('c-stop', ws)
})

test('a prompt submitted while Claude asks sets Working', { timeout: 30000 }, async () => {
  const ws = await claudeAtNeeds('c-submit')
  await hook('c-submit', 'UserPromptSubmit')
  assert.equal(await statusOf('c-submit'), 'working')
  await close('c-submit', ws)
})

// An MCP server's question, and the bare notice older Claude Code versions send without a type.
for (const [id, name, payload] of [
  ['c-elicit', 'an elicitation notice', { notification_type: 'elicitation_dialog', message: 'An MCP server needs your input' }],
  ['c-untyped', 'a notice without a type', { message: 'Claude needs your permission to use Bash' }],
]) {
  test(`${name} sets Needs you from Working`, { timeout: 30000 }, async () => {
    const ws = await board.open(id, { agent: 'claude' })
    await hook(id, 'UserPromptSubmit')
    assert.equal(await statusOf(id), 'working')
    await hook(id, 'Notification', payload)
    assert.equal(await statusOf(id), 'needs')
    await close(id, ws)
  })
}

test('an auth notice leaves Working alone', { timeout: 30000 }, async () => {
  const ws = await board.open('c-auth', { agent: 'claude' })
  await hook('c-auth', 'UserPromptSubmit')
  assert.equal(await statusOf('c-auth'), 'working')
  await hook('c-auth', 'Notification', AUTH)
  assert.equal(await statusOf('c-auth'), 'working')
  await close('c-auth', ws)
})

test('Needs you on a hook-less agent survives repaints that hide its menu and the quiet after, with one needs broadcast', { timeout: 30000 }, async () => {
  const ws = await board.open('g-repaint')
  const sent = Date.now()
  await data('g-repaint', 'SHOW_MENU_THEN_REPAINT')
  assert.ok(await board.until(async () => (await statusOf('g-repaint')) === 'needs', 3000), 'the question never showed')
  const { statusAt } = await sessionOf('g-repaint')
  await sleep(6000 - (Date.now() - sent))
  const s = await sessionOf('g-repaint')
  assert.equal(s.status, 'needs')
  assert.equal(s.statusAt, statusAt)
  assert.equal(seen.filter((e) => e.type === 'status' && e.id === 'g-repaint' && e.status === 'needs').length, 1)
  await data('g-repaint', '1')
  await data('g-repaint', 'AFTER')
  assert.ok(await board.until(async () => (await statusOf('g-repaint')) === 'working', 2000), 'the answer never set Working')
  await close('g-repaint', ws)
})

test('a plain shell never reaches Needs you', { timeout: 30000 }, async () => {
  const ws = await board.open('s-menu', { agent: 'shell' })
  await data('s-menu', "printf 'Do you want to proceed?\\n❯ 1. Yes\\n  2. No\\n'\r")
  const t0 = Date.now()
  while (Date.now() - t0 < 3000) {
    assert.notEqual(await statusOf('s-menu'), 'needs')
    await sleep(150)
  }
  await close('s-menu', ws)
})
