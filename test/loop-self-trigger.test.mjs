// Proves an output-triggered loop ignores what its console prints during the turn its own prompt
// started, and still fires on matching output once that turn has finished.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { startBoard } from './helpers/stand-in-agent.mjs'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let board

before(async () => {
  board = await startBoard()
})

after(async () => {
  await board?.stop()
})

const runsOf = async (loopId) => (await (await board.api('GET', '/api/loops')).json()).find((l) => l.id === loopId)?.runs

// A console with an output loop on it, pressed to run once.
async function outputLoop(id, instruction) {
  const ws = await board.open(id)
  const loop = await (await board.api('POST', '/api/loops', { instruction, trigger: { type: 'output', pattern: 'BUILD FAILED' }, target: { ids: [id] } })).json()
  assert.equal((await board.api('POST', `/api/loops/${loop.id}/run`, {})).status, 200)
  const close = async () => {
    await board.api('DELETE', `/api/loops/${loop.id}`)
    await board.api('DELETE', `/api/pty/${id}`)
    ws.close()
  }
  return { loop, close }
}

test('an output loop does not fire again on matching output from its own turn', async () => {
  const { loop, close } = await outputLoop('st-own-turn', 'Fix the build. STAND_IN_REPLY')
  await sleep(13000) // past the stand-in's reply and the 10 s cooldown a re-trigger would wait out
  assert.match(await board.tail('st-own-turn'), /BUILD FAILED/, 'the stand-in never replied with the pattern')
  assert.equal(await runsOf(loop.id), 1)
  await close()
})

test('an output loop fires on matching output after its turn has finished', async () => {
  const { loop, close } = await outputLoop('st-after-turn', 'Check the build. STAND_IN_LATE')
  assert.ok(await board.until(async () => (await runsOf(loop.id)) >= 2, 15000), 'the loop never fired on output after its turn')
  await close()
})
