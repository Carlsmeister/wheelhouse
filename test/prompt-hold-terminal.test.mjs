// Proves a question answered by Return in the console's own terminal releases held prompts, even when
// the agent leaves the answered menu on screen, and that moving the menu's pointer does not.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { parseAsk } from '../shared/prompts.js'
import { MENU, startBoard } from './helpers/stand-in-agent.mjs'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const askId = parseAsk(MENU).id
// Past the typing wait after the terminal's keystroke, so only a question can still hold the prompt.
const PAST_TYPING_MS = 12000

let board

before(async () => {
  board = await startBoard()
})

after(async () => {
  await board?.stop()
})

const sessionOf = async (id) => (await board.sessions()).find((s) => s.id === id)

// A console whose agent shows a menu it never clears, with the terminal's own connection to it.
async function stickyMenu(id) {
  const ws = await board.open(id)
  await board.api('POST', `/api/pty/${id}/input`, { data: 'SHOW_STICKY_MENU' })
  assert.ok(await board.until(async () => (await sessionOf(id))?.ask?.id === askId), 'the server never saw the question')
  return ws
}

const key = (ws, d) => ws.send(JSON.stringify({ t: 'i', d }))

const close = async (id, ws) => {
  await board.api('DELETE', `/api/pty/${id}`)
  ws.close()
}

test('a prompt goes in once Return answers the question in the terminal, with the menu left on screen', async () => {
  const ws = await stickyMenu('t-return')
  key(ws, '\r')
  await sleep(300)
  // The agent works below the menu it left on screen.
  await board.api('POST', '/api/pty/t-return/input', { data: 'AGENT_WORK_LINE\n' })
  assert.equal((await board.api('POST', '/api/pty/t-return/input', { prompt: 'AFTER_TERMINAL_ANSWER' })).status, 200)
  assert.ok(
    await board.until(() => board.received('t-return').includes('AFTER_TERMINAL_ANSWER\r'), PAST_TYPING_MS),
    'the prompt stayed held after the question was answered in the terminal',
  )
  assert.notEqual((await sessionOf('t-return')).status, 'needs')
  await close('t-return', ws)
})

test('a prompt stays held when an arrow key moves the pointer of the question in the terminal', async () => {
  const ws = await stickyMenu('t-arrow')
  key(ws, '\x1b[B')
  assert.equal((await board.api('POST', '/api/pty/t-arrow/input', { prompt: 'AFTER_ARROW_KEY' })).status, 200)
  await sleep(PAST_TYPING_MS / 2)
  assert.ok(!board.received('t-arrow').includes('AFTER_ARROW_KEY'), 'the prompt went in over the question')
  const s = await sessionOf('t-arrow')
  assert.equal(s.status, 'needs')
  assert.equal(s.held, true)
  await close('t-arrow', ws)
})
