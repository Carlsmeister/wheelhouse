// Proves the server hands off once per completion: two genuine completions of the same wire both
// arrive, and one completion posted by two open tabs arrives once.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { startBoard } from './helpers/stand-in-agent.mjs'
import { waitForShell } from './helpers/server-readiness.mjs'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let board

before(async () => {
  board = await startBoard()
})

after(async () => {
  await board?.stop()
})

const count = (to) => board.received(to).split('just replied').length - 1

// A shell as the source and a stand-in agent as the target, with ids of the test's own.
async function pair(from, to) {
  const [a, b] = await Promise.all([board.open(from, { agent: 'shell' }), board.open(to)])
  await waitForShell({ ws: a, id: from, tail: board.tail, assertAlive: board.fixture.assertAlive, diagnostics: board.fixture.diagnostics })
  const post = async (extra) =>
    (await board.api('POST', '/api/handoff', { from, to, fromName: 'Maya', toName: 'Otto', mode: 'reply', ...extra })).json()
  const close = async () => {
    for (const [id, ws] of [[from, a], [to, b]]) {
      await board.api('DELETE', `/api/pty/${id}`)
      ws.close()
    }
  }
  return { post, close }
}

test('two completions of the same pair and mode 5 s apart both hand off', async () => {
  const { post, close } = await pair('t-two-from', 't-two-to')
  const t = Date.now()
  const first = await post({ at: t })
  const second = await post({ at: t + 5000 })
  assert.equal(first.sent, true)
  assert.equal(second.sent, true)
  assert.ok(await board.until(() => count('t-two-to') === 2, 15000), `arrivals: ${count('t-two-to')}`)
  await close()
})

test('one completion posted twice, as two open tabs do, hands off once', async () => {
  const { post, close } = await pair('t-tabs-from', 't-tabs-to')
  const t = Date.now()
  const first = await post({ at: t })
  const second = await post({ at: t })
  assert.equal(first.sent, true)
  assert.equal(second.duplicate, true)
  assert.ok(await board.until(() => count('t-tabs-to') === 1, 15000), `arrivals: ${count('t-tabs-to')}`)
  await sleep(1500)
  assert.equal(count('t-tabs-to'), 1)
  await close()
})

test('a tab posting an older completion after a newer one hands off nothing', async () => {
  const { post, close } = await pair('t-old-from', 't-old-to')
  const t = Date.now()
  const first = await post({ at: t + 5000 })
  const second = await post({ at: t })
  assert.equal(first.sent, true)
  assert.equal(second.duplicate, true)
  assert.ok(await board.until(() => count('t-old-to') === 1, 15000), `arrivals: ${count('t-old-to')}`)
  await sleep(1500)
  assert.equal(count('t-old-to'), 1)
  await close()
})

test('a hand-off without a completion is never a duplicate', async () => {
  const { post, close } = await pair('t-click-from', 't-click-to')
  const first = await post({ at: Date.now() })
  const second = await post({})
  const third = await post({})
  assert.deepEqual([first.sent, second.sent, third.sent], [true, true, true])
  await close()
})
