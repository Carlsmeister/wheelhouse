// Proves a hand-off issued at Claude's Stop hook forwards the reply that reaches the transcript after it.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { startBoard } from './helpers/stand-in-agent.mjs'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let board

before(async () => {
  board = await startBoard({ standIns: ['gemini', 'claude'] })
})

after(async () => {
  await board?.stop()
})

const handoff = (body) => board.api('POST', '/api/handoff', { fromName: 'Ada', toName: 'Rex', ...body })

// A Claude console whose Stop hook has fired while its transcript still ends on thinking, as a real
// one can: `land` writes the final reply that follows.
async function claudeAtStop(id, earlier) {
  const file = path.join(board.home, '.claude', 'projects', 'p', `${id}.jsonl`)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const entries = [
    { type: 'user', message: { content: 'first task' } },
    { type: 'assistant', message: { content: [{ type: 'text', text: earlier }] } },
    { type: 'user', message: { content: 'second task' } },
    { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file: 'a.js' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', content: 'ok' }] } },
    { type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'done reading' }] } },
  ]
  fs.writeFileSync(file, entries.map((e) => JSON.stringify(e)).join('\n'))
  await board.open(id, { agent: 'claude' })
  await board.api('POST', `/api/hook/${id}/Stop`, { transcript_path: file })
  return { land: (text) => fs.appendFileSync(file, '\n' + JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } })) }
}

const remove = (...ids) => Promise.all(ids.map((id) => board.api('DELETE', `/api/pty/${id}`)))

test('a hand-off issued after Stop forwards the reply that lands within the wait, not the previous one', async () => {
  const { land } = await claudeAtStop('w-from', 'OLD_REPLY')
  await board.open('w-to')
  const sent = handoff({ from: 'w-from', to: 'w-to', mode: 'reply' })
  await sleep(800)
  land('NEW_REPLY')
  assert.equal((await (await sent).json()).sent, true)
  assert.ok(await board.until(() => /Ada just replied:[\s\S]*NEW_REPLY/.test(board.received('w-to'))), 'the new reply never arrived')
  assert.ok(!board.received('w-to').includes('OLD_REPLY'), 'the previous reply was forwarded')
  await remove('w-from', 'w-to')
})

test("a reviewer's fixes that land after Stop go back as feedback, though its previous round approved", async () => {
  const { land } = await claudeAtStop('w-rev', 'Round one is fine.\nAPPROVED')
  await board.open('w-author')
  const sent = handoff({ from: 'w-rev', to: 'w-author', mode: 'feedback' })
  await sleep(800)
  land('FIX_THIS: rename add.js')
  const r = await (await sent).json()
  assert.notEqual(r.approved, true, "the previous round's APPROVED ended this one")
  assert.equal(r.sent, true)
  assert.ok(await board.until(() => /Review from Ada:[\s\S]*FIX_THIS/.test(board.received('w-author'))))
  await remove('w-rev', 'w-author')
})

test('two wires from one console both forward the reply that lands after Stop', async () => {
  const { land } = await claudeAtStop('w-two', 'OLD_REPLY')
  await board.open('w-b')
  await board.open('w-c')
  const sent = [handoff({ from: 'w-two', to: 'w-b', mode: 'reply' }), handoff({ from: 'w-two', to: 'w-c', mode: 'reply' })]
  await sleep(800)
  land('NEW_REPLY')
  for (const r of await Promise.all(sent)) assert.equal((await r.json()).sent, true)
  assert.ok(await board.until(() => board.received('w-b').includes('NEW_REPLY')), 'w-b never got the new reply')
  assert.ok(await board.until(() => board.received('w-c').includes('NEW_REPLY')), 'w-c never got the new reply')
  await remove('w-two', 'w-b', 'w-c')
})

test('a hand-off whose final reply never lands goes ahead after the wait', async () => {
  await claudeAtStop('w-none', 'OLD_REPLY')
  await board.open('w-to2')
  const t0 = Date.now()
  const res = await handoff({ from: 'w-none', to: 'w-to2', mode: 'reply' })
  assert.equal(res.status, 200)
  assert.equal((await res.json()).sent, true)
  assert.ok(Date.now() - t0 < 8000, 'the hand-off waited past its cap')
  assert.ok(await board.until(() => board.received('w-to2').includes('just replied')))
  await remove('w-none', 'w-to2')
})
