// Proves the user's own Return or Esc in a Claude console clears a question status that no hook
// clears, so held prompts go in, and that other keystrokes leave it standing.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { startBoard } from './helpers/stand-in-agent.mjs'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let board

before(async () => {
  board = await startBoard()
  // The stand-in under Claude's name, so the console is a hooked one.
  const bin = path.join(board.home, 'stand-in', 'bin')
  fs.copyFileSync(path.join(bin, 'gemini'), path.join(bin, 'claude'))
  fs.chmodSync(path.join(bin, 'claude'), 0o755)
})

after(async () => {
  await board?.stop()
})

const sessionOf = async (id) => (await board.sessions()).find((s) => s.id === id)
const prompt = (id, text) => board.api('POST', `/api/pty/${id}/input`, { prompt: text })
const key = (ws, d) => ws.send(JSON.stringify({ t: 'i', d }))

// A Claude console whose permission question was answered in its own terminal: no hook follows.
async function claudeAtNeeds(id) {
  const ws = await board.open(id, { agent: 'claude' })
  assert.ok(await board.until(async () => (await board.tail(id)).includes('STAND_IN_READY'), 15000), 'the stand-in never started')
  await sleep(1500) // the attach's resize quiet second
  await board.api('POST', `/api/hook/${id}/Notification`, { notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash' })
  assert.equal((await sessionOf(id)).status, 'needs')
  return ws
}

async function close(id, ws) {
  await board.api('DELETE', `/api/pty/${id}`)
  ws.close()
}

for (const [name, d] of [['Esc', '\x1b'], ['Return', '\r']]) {
  test(`${name} in the console releases a prompt held by a question status`, { timeout: 30000 }, async () => {
    const id = `c-${name.toLowerCase()}`
    const text = `AFTER_${name.toUpperCase()}`
    const ws = await claudeAtNeeds(id)
    assert.equal((await prompt(id, text)).status, 200)
    assert.ok(await board.until(async () => (await sessionOf(id)).held === true, 2000), 'the prompt was never held')
    assert.ok(!board.received(id).includes(text), 'the prompt went in over the question status')
    key(ws, d)
    assert.ok(await board.until(async () => (await sessionOf(id)).status !== 'needs', 2000), 'the status stayed at needs')
    // The held prompt first waits out the pause after the user's keystroke.
    assert.ok(await board.until(() => board.received(id).includes(`${text}\r`), 12000), 'the prompt stayed held')
    await close(id, ws)
  })
}

test('a letter typed in the console leaves the question status and its prompt held', { timeout: 30000 }, async () => {
  const ws = await claudeAtNeeds('c-letter')
  key(ws, 'x')
  assert.equal((await prompt('c-letter', 'STILL_HELD')).status, 200)
  await sleep(6500) // past the pause after the keystroke
  const s = await sessionOf('c-letter')
  assert.equal(s.status, 'needs')
  assert.equal(s.held, true)
  assert.ok(!board.received('c-letter').includes('STILL_HELD'), 'the prompt went in')
  await close('c-letter', ws)
})

test('a multi-line paste carrying Return leaves the question status and its prompt held', { timeout: 30000 }, async () => {
  const ws = await claudeAtNeeds('c-paste')
  key(ws, '\x1b[200~one\rtwo\x1b[201~')
  assert.equal((await prompt('c-paste', 'STILL_HELD')).status, 200)
  await sleep(6500) // past the pause after the keystroke
  const s = await sessionOf('c-paste')
  assert.equal(s.status, 'needs')
  assert.equal(s.held, true)
  assert.ok(!board.received('c-paste').includes('STILL_HELD'), 'the prompt went in')
  await close('c-paste', ws)
})
