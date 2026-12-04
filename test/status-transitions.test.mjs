// Proves Needs you stands while its question waits: later output, the idle timer, tool hooks and the
// idle notice leave it, and only an answer, the board's Stop or a new prompt moves the console on.
// Codex's OSC 9 notifications set Needs you, which its later output leaves alone, and Done, which only
// its end-of-turn redraw leaves alone.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import WebSocket from 'ws'
import { startBoard } from './helpers/stand-in-agent.mjs'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let board
let events
const seen = []

before(async () => {
  board = await startBoard({ standIns: ['gemini', 'claude', 'codex'] })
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

test('Ctrl-C that drops a hook-less console\'s menu answers it, and the next output is not held at Needs you', { timeout: 30000 }, async () => {
  const ws = await board.open('g-ctrlc')
  await data('g-ctrlc', 'SHOW_MENU')
  assert.ok(await board.until(async () => (await statusOf('g-ctrlc')) === 'needs', 3000), 'the question never showed')
  await key('g-ctrlc', ws, '\x03')
  await sleep(300)
  await data('g-ctrlc', 'AFTER')
  assert.ok(await board.until(async () => (await statusOf('g-ctrlc')) !== 'needs', 3000), 'Ctrl-C left the card at Needs you')
  await close('g-ctrlc', ws)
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

const reaches = (id, status, ms = 3000) => board.until(async () => (await statusOf(id)) === status, ms)

// Fails as soon as the console shows one of `statuses` within `ms`.
async function never(id, statuses, ms) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    const status = await statusOf(id)
    assert.ok(!statuses.includes(status), `${id} reached ${status}`)
    await sleep(150)
  }
}

test('a Codex console starts with approval and turn-complete notifications as OSC 9', { timeout: 30000 }, async () => {
  const ws = await board.open('x-argv', { agent: 'codex' })
  const argv = JSON.parse(fs.readFileSync(path.join(board.home, 'argv-x-argv.json'), 'utf8'))
  assert.deepEqual(argv, [
    '-c', 'tui.notifications=["agent-turn-complete","approval-requested"]',
    '-c', 'tui.notification_method="osc9"',
    '-c', 'tui.notification_condition="always"',
  ])
  await close('x-argv', ws)
})

test("Codex's approval notice sets Needs you that output keeps until a keystroke answers", { timeout: 30000 }, async () => {
  const ws = await board.open('x-approve', { agent: 'codex' })
  await data('x-approve', 'OSC_APPROVAL')
  assert.ok(await reaches('x-approve', 'needs'), 'the approval notice never set Needs you')
  assert.equal((await sessionOf('x-approve')).ask, null)
  await data('x-approve', 'STAND_IN_BURST')
  await sleep(3500)
  assert.equal(await statusOf('x-approve'), 'needs')
  await key('x-approve', ws, 'y')
  await data('x-approve', 'STAND_IN_BURST')
  assert.ok(await reaches('x-approve', 'working'), 'output after the answer never set Working')
  await close('x-approve', ws)
})

test("Codex's turn-complete notice sets Done that redraws keep until the person types", { timeout: 30000 }, async () => {
  const ws = await board.open('x-done', { agent: 'codex' })
  // One input: typing after the notice would itself move Done to Ready.
  const sent = Date.now()
  await data('x-done', 'OSC_DONE STAND_IN_BURST')
  assert.ok(await reaches('x-done', 'done'), 'the turn-complete notice never set Done')
  // The burst's last line comes 1 s after the send and its settle 2.5 s later: check 1 s past that.
  await sleep(Math.max(0, 4500 - (Date.now() - sent)))
  assert.equal(await statusOf('x-done'), 'done')
  await key('x-done', ws, 'a')
  assert.ok(await reaches('x-done', 'idle', 5000), 'typing never set Ready')
  await close('x-done', ws)
})

// One input each: the notice now, then the next turn's lines (3 s later, or 1 s later and on past
// the 2 s grace) and its own notice, with no typing.
for (const [name, id, turn] of [
  ['a turn Codex starts by itself after its Done sets Working, and its notice sets and broadcasts Done again', 'x-next', 'STAND_IN_NEXT_TURN'],
  ["a turn Codex starts by itself inside its Done's redraw grace sets Working once it outlasts the grace", 'x-early', 'STAND_IN_EARLY_TURN'],
]) {
  test(name, { timeout: 30000 }, async () => {
    const ws = await board.open(id, { agent: 'codex' })
    const statuses = () => seen.filter((e) => e.type === 'status' && e.id === id).map((e) => e.status)
    await data(id, `OSC_DONE ${turn}`)
    assert.ok(await board.until(() => statuses().includes('done'), 3000), 'the turn-complete notice never broadcast Done')
    const at = statuses().indexOf('done')
    assert.ok(await board.until(() => statuses().slice(at + 1).includes('done'), 8000), "the next turn's notice broadcast no Done")
    assert.deepEqual(statuses().slice(at), ['done', 'working', 'done'])
    await close(id, ws)
  })
}

test('a split OSC 9 still counts and a progress report does not', { timeout: 30000 }, async () => {
  const split = await board.open('x-split', { agent: 'codex' })
  await data('x-split', 'OSC_SPLIT')
  assert.ok(await reaches('x-split', 'needs'), 'the split notice never set Needs you')
  await close('x-split', split)
  const progress = await board.open('x-progress', { agent: 'codex' })
  await data('x-progress', 'OSC_PROGRESS')
  await never('x-progress', ['needs', 'done'], 2000)
  await close('x-progress', progress)
})

test('a hook-less agent without notifications ignores OSC 9', { timeout: 30000 }, async () => {
  const ws = await board.open('g-osc')
  await data('g-osc', 'OSC_DONE')
  await never('g-osc', ['done'], 2000)
  await close('g-osc', ws)
})

test("a loop's prompt moves a Codex Done to Working", { timeout: 30000 }, async () => {
  const ws = await board.open('x-loop', { agent: 'codex' })
  await data('x-loop', 'OSC_DONE')
  assert.ok(await reaches('x-loop', 'done'), 'the turn-complete notice never set Done')
  const loop = await (await board.api('POST', '/api/loops', { instruction: 'NEXT_TURN', trigger: { type: 'schedule', everyMs: 60000 }, target: { ids: ['x-loop'] } })).json()
  try {
    assert.equal((await board.api('POST', `/api/loops/${loop.id}/run`, {})).status, 200)
    assert.ok(await board.until(() => board.received('x-loop').includes('NEXT_TURN\r'), 15000), 'the prompt never went in')
    assert.equal(await statusOf('x-loop'), 'working')
  } finally {
    await board.api('DELETE', `/api/loops/${loop.id}`)
  }
  await close('x-loop', ws)
})

// Codex's Done comes from its notice only: the estimate is for agents with neither hooks nor notices.
test('a prompt to Codex whose turn goes quiet without its notice ends idle, not done', { timeout: 30000 }, async () => {
  const ws = await board.open('x-no-notice', { agent: 'codex' })
  await board.api('POST', '/api/pty/x-no-notice/input', { prompt: 'Run the build. STAND_IN_REPLY' })
  assert.ok(await board.until(async () => (await board.tail('x-no-notice')).split('BUILD FAILED').length === 4, 8000), 'the lines never came')
  assert.ok(await reaches('x-no-notice', 'idle', 8000), 'the quiet never settled to idle')
  const all = seen.filter((e) => e.type === 'status' && e.id === 'x-no-notice').map((e) => e.status)
  assert.ok(!all.includes('done'), `a turn with no notice reached done: ${all}`)
  await close('x-no-notice', ws)
})
