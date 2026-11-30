// Proves automatic prompts wait until the user has stopped typing in a console for 5 s.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { startBoard } from './helpers/stand-in-agent.mjs'
import { waitForShell } from './helpers/server-readiness.mjs'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const at = (t) => sleep(Math.max(0, t - Date.now()))

let board

before(async () => {
  board = await startBoard()
})

after(async () => {
  await board?.stop()
})

const keystroke = (ws) => ws.send(JSON.stringify({ t: 'i', d: 'k' }))
const prompt = (id, text) => board.api('POST', `/api/pty/${id}/input`, { prompt: text })
const close = async (id, ws) => {
  await board.api('DELETE', `/api/pty/${id}`)
  ws.close()
}

async function openShell(id) {
  const ws = await board.open(id, { agent: 'shell' })
  await waitForShell({ ws, id, tail: board.tail, assertAlive: board.fixture.assertAlive, diagnostics: board.fixture.diagnostics })
  return ws
}

test('a prompt waits until 5 s after the last keystroke', async () => {
  const ws = await board.open('t-late')
  keystroke(ws)
  const t0 = Date.now()
  assert.equal((await prompt('t-late', 'TYPED_LATE')).status, 200)
  await at(t0 + 3000)
  assert.ok(!board.received('t-late').includes('TYPED_LATE'), 'the prompt went in while the user was typing')
  assert.ok(await board.until(() => board.received('t-late').includes('TYPED_LATE\r'), 10000), 'the prompt never went in')
  const arrived = Date.now() - t0
  assert.ok(arrived >= 4900, `the prompt went in ${arrived} ms after the keystroke`)
  await close('t-late', ws)
})

test('a scheduled loop run and a hand-off wait for the typing pause too', async () => {
  const [from, to] = await Promise.all([openShell('t-from'), board.open('t-to')])
  keystroke(to)
  const t0 = Date.now()
  const loop = await (await board.api('POST', '/api/loops', { instruction: 'LOOP_TYPED', trigger: { type: 'schedule', everyMs: 60000 }, target: { ids: ['t-to'] }, stop: {} })).json()
  assert.equal((await board.api('POST', `/api/loops/${loop.id}/run`, {})).status, 200)
  assert.equal((await board.api('POST', '/api/handoff', { from: 't-from', to: 't-to', fromName: 'Maya', toName: 'Otto', mode: 'reply' })).status, 200)
  await at(t0 + 3000)
  const early = board.received('t-to')
  assert.ok(!early.includes('LOOP_TYPED'), 'the loop went in while the user was typing')
  assert.ok(!early.includes('just replied'), 'the hand-off went in while the user was typing')
  assert.ok(await board.until(() => board.received('t-to').includes('LOOP_TYPED') && board.received('t-to').includes('just replied'), 10000), 'the prompts never went in')
  await board.api('DELETE', `/api/loops/${loop.id}`)
  await close('t-from', from)
  await close('t-to', to)
})

test('a keystroke during the wait pushes the prompt back', async () => {
  const ws = await board.open('t-pushed')
  keystroke(ws)
  const t0 = Date.now()
  assert.equal((await prompt('t-pushed', 'PUSHED_BACK')).status, 200)
  await at(t0 + 3000)
  keystroke(ws)
  await at(t0 + 6500)
  assert.ok(!board.received('t-pushed').includes('PUSHED_BACK'), 'the prompt went in before the second pause ended')
  assert.ok(await board.until(() => board.received('t-pushed').includes('PUSHED_BACK\r'), t0 + 11000 - Date.now()), 'the prompt never went in')
  await close('t-pushed', ws)
})
