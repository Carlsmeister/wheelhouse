// Proves the server refuses automatic prompts to a plain shell console, which would run them as commands.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { startBoard } from './helpers/stand-in-agent.mjs'
import { waitForShell } from './helpers/server-readiness.mjs'

const LOOP_NOTE = 'Skips plain shells: they would run the instruction as commands.'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let board

before(async () => {
  board = await startBoard()
})

after(async () => {
  await board?.stop()
})

async function openShell(id) {
  const ws = await board.open(id, { agent: 'shell' })
  await waitForShell({ ws, id, tail: board.tail, assertAlive: board.fixture.assertAlive, diagnostics: board.fixture.diagnostics })
  return ws
}

test('a prompt to a plain shell is refused and types nothing', async () => {
  const ws = await openShell('r-shell-input')
  const res = await board.api('POST', '/api/pty/r-shell-input/input', { prompt: 'echo REFUSED_$((1+1))' })
  assert.equal(res.status, 400)
  assert.match((await res.json()).error, /plain shell/)
  await sleep(1500)
  assert.ok(!(await board.tail('r-shell-input')).includes('REFUSED'), 'the prompt reached the shell')
  await board.api('DELETE', '/api/pty/r-shell-input'); ws.close()
})

test('a hand-off to a plain shell is refused and types nothing', async () => {
  const [agent, shell] = await Promise.all([board.open('r-handoff-from'), openShell('r-handoff-to')])
  const res = await board.api('POST', '/api/handoff', { from: 'r-handoff-from', to: 'r-handoff-to', fromName: 'Maya', toName: 'Otto', mode: 'reply' })
  assert.equal(res.status, 400)
  assert.match((await res.json()).error, /plain shell/)
  await sleep(1500)
  assert.ok(!(await board.tail('r-handoff-to')).includes('just replied'), 'the hand-off reached the shell')
  await board.api('DELETE', '/api/pty/r-handoff-from'); agent.close()
  await board.api('DELETE', '/api/pty/r-handoff-to'); shell.close()
})

test('a loop skips a plain shell, counts no run and says why', async () => {
  const ws = await openShell('r-loop-shell')
  const loop = await (await board.api('POST', '/api/loops', { instruction: 'echo LOOP_SHELL_$((1+1))', trigger: { type: 'schedule', everyMs: 60000 }, target: { ids: ['r-loop-shell'] }, stop: {} })).json()
  assert.equal((await board.api('POST', `/api/loops/${loop.id}/run`, {})).status, 200)
  await sleep(1500)
  const after = (await (await board.api('GET', '/api/loops')).json()).find((l) => l.id === loop.id)
  assert.equal(after.runs, 0)
  assert.equal(after.note, LOOP_NOTE)
  assert.ok(!(await board.tail('r-loop-shell')).includes('LOOP_SHELL_2'), 'the loop typed into the shell')
  await board.api('DELETE', `/api/loops/${loop.id}`)
  await board.api('DELETE', '/api/pty/r-loop-shell'); ws.close()
})
