// Proves the stand-in agent the server tests type prompts into, on its own server and HOME.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { parseAsk } from '../shared/prompts.js'
import { MENU, startBoard } from './helpers/stand-in-agent.mjs'

let board

before(async () => {
  board = await startBoard()
})

after(async () => {
  await board?.stop()
})

test('the stand-in starts as an agent console, records what it receives and asks a question', async () => {
  const ws = await board.open('t-proof')
  assert.equal((await board.sessions()).find((s) => s.id === 't-proof').agent, 'gemini')
  assert.equal((await board.api('POST', '/api/pty/t-proof/input', { prompt: 'PROOF_TEXT' })).status, 200)
  assert.ok(await board.until(() => board.received('t-proof').includes('PROOF_TEXT\r')), 'the prompt never reached the stand-in')
  await board.api('POST', '/api/pty/t-proof/input', { data: 'SHOW_MENU' })
  const askId = parseAsk(MENU).id
  assert.ok(await board.until(async () => { const s = (await board.sessions()).find((x) => x.id === 't-proof'); return s.ask?.id === askId && s.status === 'needs' }), 'the server never saw the question')
  assert.equal((await board.api('POST', '/api/pty/t-proof/choose', { askId, index: 0 })).status, 200)
  assert.ok(await board.until(async () => (await board.tail('t-proof')).includes('ANSWERED')), 'the stand-in never got the answer')
  await board.api('DELETE', '/api/pty/t-proof'); ws.close()
})
