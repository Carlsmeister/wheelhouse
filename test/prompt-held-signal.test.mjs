// Proves the board is told while a console holds an automatic prompt behind a question, and told
// again once the prompt is delivered or dropped.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import WebSocket from 'ws'
import { parseAsk } from '../shared/prompts.js'
import { MENU, startBoard } from './helpers/stand-in-agent.mjs'

const askId = parseAsk(MENU).id

let board
let events
const seen = []

before(async () => {
  board = await startBoard()
  events = new WebSocket(`ws://127.0.0.1:${board.fixture.port}/ws/events`, { origin: 'http://localhost:5173' })
  events.on('message', (m) => seen.push(JSON.parse(String(m))))
  await new Promise((r) => events.on('open', r))
})

after(async () => {
  events?.close()
  await board?.stop()
})

const heldEvent = (id, v) => seen.some((e) => e.type === 'held' && e.id === id && e.held === v)
const heldOf = async (id) => (await board.sessions()).find((s) => s.id === id)?.held
const show = (id) => board.api('POST', `/api/pty/${id}/input`, { data: 'SHOW_MENU' })
const asked = (id) => board.until(async () => (await board.sessions()).find((s) => s.id === id)?.ask?.id === askId)
const prompt = (id, text) => board.api('POST', `/api/pty/${id}/input`, { prompt: text })
const choose = (id) => board.api('POST', `/api/pty/${id}/choose`, { askId, index: 0 })
const close = async (id, ws) => {
  await board.api('DELETE', `/api/pty/${id}`)
  ws.close()
}

async function holdBehindQuestion(id, text) {
  const ws = await board.open(id)
  await show(id)
  assert.ok(await asked(id), 'the server never saw the question')
  assert.equal((await prompt(id, text)).status, 200)
  assert.ok(await board.until(async () => heldEvent(id, true) && (await heldOf(id)) === true), 'the board was never told the prompt is held')
  return ws
}

test('a console holding a prompt says so until the prompt goes in', async () => {
  const ws = await holdBehindQuestion('s-held', 'SIGNAL_HELD')
  assert.equal((await choose('s-held')).status, 200)
  assert.ok(
    await board.until(async () => heldEvent('s-held', false) && (await heldOf('s-held')) === false && board.received('s-held').includes('SIGNAL_HELD\r')),
    'the board still shows the delivered prompt as held',
  )
  await close('s-held', ws)
})

test('a held prompt dropped with its console stops showing as held', async () => {
  const ws = await holdBehindQuestion('s-dropped', 'SIGNAL_DROPPED')
  await close('s-dropped', ws)
  assert.ok(await board.until(() => heldEvent('s-dropped', false)), 'the board still shows the dropped prompt as held')
})

test('a prompt waiting for a typing pause does not show as held', async () => {
  const ws = await board.open('s-typing')
  ws.send(JSON.stringify({ t: 'i', d: 'k' }))
  assert.equal((await prompt('s-typing', 'TYPING_ONLY')).status, 200)
  assert.ok(await board.until(() => board.received('s-typing').includes('TYPING_ONLY\r'), 10000), 'the prompt never went in')
  assert.ok(!heldEvent('s-typing', true), 'a typing pause showed as a held prompt')
  await close('s-typing', ws)
})
