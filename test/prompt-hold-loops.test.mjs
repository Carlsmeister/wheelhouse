// Proves a loop's prompt held behind a question is dropped when the user deletes or pauses the loop,
// and still goes in when the loop finishes on its own.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { parseAsk } from '../shared/prompts.js'
import { MENU, startBoard } from './helpers/stand-in-agent.mjs'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const askId = parseAsk(MENU).id

let board

before(async () => {
  board = await startBoard()
})

after(async () => {
  await board?.stop()
})

const sessionOf = async (id) => (await board.sessions()).find((s) => s.id === id)

// A console showing a question, and a schedule loop whose round is held behind it.
async function heldRound(id, instruction, stop = {}) {
  const ws = await board.open(id)
  await board.api('POST', `/api/pty/${id}/input`, { data: 'SHOW_MENU' })
  assert.ok(await board.until(async () => (await sessionOf(id))?.ask?.id === askId), 'the server never saw the question')
  const loop = await (await board.api('POST', '/api/loops', { instruction, trigger: { type: 'schedule', everyMs: 60000 }, target: { ids: [id] }, stop })).json()
  assert.equal((await board.api('POST', `/api/loops/${loop.id}/run`, {})).status, 200)
  assert.ok(await board.until(async () => (await sessionOf(id))?.held === true), 'the round was never held')
  const answer = async () => {
    assert.equal((await board.api('POST', `/api/pty/${id}/choose`, { askId, index: 0 })).status, 200)
    assert.ok(await board.until(() => board.received(id).includes('\r')), 'the answer never went in')
  }
  const close = async () => {
    await board.api('DELETE', `/api/loops/${loop.id}`)
    await board.api('DELETE', `/api/pty/${id}`)
    ws.close()
  }
  return { loop, answer, close }
}

test('a held loop prompt never goes in once the loop is deleted', async () => {
  const { loop, answer, close } = await heldRound('l-deleted', 'DELETED_LOOP_TEXT')
  assert.equal((await board.api('DELETE', `/api/loops/${loop.id}`)).status, 200)
  await answer()
  await sleep(2500)
  assert.ok(!board.received('l-deleted').includes('DELETED_LOOP_TEXT'), 'the deleted loop typed its instruction')
  assert.equal((await sessionOf('l-deleted')).held, false)
  await close()
})

test('a held loop prompt never goes in once the loop is paused', async () => {
  const { loop, answer, close } = await heldRound('l-paused', 'PAUSED_LOOP_TEXT')
  assert.equal((await board.api('POST', `/api/loops/${loop.id}/active`, { on: false })).status, 200)
  await answer()
  await sleep(2500)
  assert.ok(!board.received('l-paused').includes('PAUSED_LOOP_TEXT'), 'the paused loop typed its instruction')
  assert.equal((await sessionOf('l-paused')).held, false)
  await close()
})

test('a loop that reached its run limit still sends its held round once the question is answered', async () => {
  const { loop, answer, close } = await heldRound('l-limit', 'LAST_ROUND_TEXT', { runs: 1 })
  const finished = (await (await board.api('GET', '/api/loops')).json()).find((l) => l.id === loop.id)
  assert.deepEqual([finished.active, finished.finishedReason], [false, 'run limit'])
  await answer()
  assert.ok(await board.until(() => board.received('l-limit').includes('LAST_ROUND_TEXT\r')), 'the last round never went in')
  await close()
})
