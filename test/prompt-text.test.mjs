// Proves prompt text reaches an agent console without control characters, newlines and tabs kept.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { startBoard } from './helpers/stand-in-agent.mjs'

const EMPTY_REFUSAL = 'The prompt is empty once control characters are removed.'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let board

before(async () => {
  board = await startBoard()
})

after(async () => {
  await board?.stop()
})

test('control characters are stripped from prompt text while newlines and tabs survive', async () => {
  const ws = await board.open('p-clean')
  const res = await board.api('POST', '/api/pty/p-clean/input', { prompt: 'A\x1b[201~B\x07C\u0085D\u009bE\x7fF\r\nG\tH' })
  assert.equal(res.status, 200)
  const expected = '\x1b[200~A[201~BCDEF\nG\tH\x1b[201~\r'
  assert.ok(await board.until(() => board.received('p-clean').includes(expected)), `received ${JSON.stringify(board.received('p-clean'))}`)
  await board.api('DELETE', '/api/pty/p-clean'); ws.close()
})

test('a prompt of only control characters is refused', async () => {
  const ws = await board.open('p-empty')
  const status = (await board.sessions()).find((s) => s.id === 'p-empty').status
  const res = await board.api('POST', '/api/pty/p-empty/input', { prompt: '\x1b\x07\r' })
  assert.equal(res.status, 400)
  assert.equal((await res.json()).error, EMPTY_REFUSAL)
  await sleep(1500)
  assert.equal(board.received('p-empty'), '')
  assert.equal((await board.sessions()).find((s) => s.id === 'p-empty').status, status)
  await board.api('DELETE', '/api/pty/p-empty'); ws.close()
})

test('a prompt that is only whitespace once control characters are removed is refused', async () => {
  const ws = await board.open('p-blank')
  const res = await board.api('POST', '/api/pty/p-blank/input', { prompt: '\x07  ' })
  assert.equal(res.status, 400)
  assert.equal((await res.json()).error, EMPTY_REFUSAL)
  await sleep(1500)
  assert.equal(board.received('p-blank'), '')
  await board.api('DELETE', '/api/pty/p-blank'); ws.close()
})
