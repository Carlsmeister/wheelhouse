// Proves an agent without hooks reaches Done when it goes quiet after a turn, and Idle otherwise.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import WebSocket from 'ws'
import { REFUSAL_MENU, startBoard } from './helpers/stand-in-agent.mjs'
import { parseAsk } from '../shared/prompts.js'
import { waitForShell } from './helpers/server-readiness.mjs'

let board
let events
const seen = []

before(async () => {
  board = await startBoard()
  events = new WebSocket(`ws://127.0.0.1:${board.fixture.port}/ws/events`, { origin: 'http://localhost:5173' })
  events.on('message', (m) => seen.push(JSON.parse(String(m))))
  await new Promise((r) => events.on('open', r))
})

after(async () => {
  events?.close()
  await board?.stop()
})

const statuses = (id) => seen.filter((e) => e.type === 'status' && e.id === id).map((e) => e.status)
const statusOf = async (id) => (await board.sessions()).find((s) => s.id === id)?.status
const prompt = (id, text) => board.api('POST', `/api/pty/${id}/input`, { prompt: text })
const key = (ws, d) => ws.send(JSON.stringify({ t: 'i', d }))
const count = (text, word) => text.split(word).length - 1
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const close = async (id, ws) => {
  await board.api('DELETE', `/api/pty/${id}`)
  ws.close()
}

test('a hook-less console that gets a prompt, prints and goes quiet reaches done after its last line', async () => {
  const id = 'hd-prompt'
  const ws = await board.open(id)
  await prompt(id, 'Run the build. STAND_IN_REPLY')
  assert.ok(await board.until(async () => (await statusOf(id)) === 'done', 12000), `never done: ${statuses(id)}`)
  assert.equal(count(await board.tail(id), 'BUILD FAILED'), 3, 'done came before the last line')
  assert.equal(statuses(id).at(-1), 'done')
  assert.equal(statuses(id).filter((x) => x === 'done').length, 1)
  await close(id, ws)
})

test('a hook-less console that prints on its own after its turn ends idle, not done again', async () => {
  const id = 'hd-late'
  const ws = await board.open(id)
  // The startup output falls in the attach's quiet second, so the event stream may hold no status yet.
  assert.equal(await statusOf(id), 'idle')
  await prompt(id, 'Check later. STAND_IN_LATE')
  assert.ok(await board.until(async () => (await statusOf(id)) === 'done', 8000), `never done: ${statuses(id)}`)
  assert.ok(
    await board.until(async () => (await board.tail(id)).includes('BUILD FAILED') && (await statusOf(id)) === 'idle', 12000),
    `the late line never settled to idle: ${statuses(id)}`,
  )
  const all = statuses(id)
  assert.equal(all.filter((x) => x === 'done').length, 1)
  assert.deepEqual(all.slice(all.indexOf('done') + 1), ['working', 'idle'])
  await close(id, ws)
})

// Only a notified Done (Codex) holds through a redraw; an estimated one is taken back by any output.
test('a hook-less console that prints within two seconds of its estimated done goes back to working, then idle', async () => {
  const id = 'hd-early-late'
  const ws = await board.open(id)
  // The prompt's echo goes quiet at about 0 s, so Done lands at about 2.5 s; the line comes at 3.5 s, 1 s into the 2 s window.
  await prompt(id, 'Check soon. STAND_IN_AFTER_DONE')
  assert.ok(await board.until(async () => (await statusOf(id)) === 'done', 12000), `never done: ${statuses(id)}`)
  assert.ok(
    await board.until(async () => count(await board.tail(id), 'BUILD FAILED') === 1 && (await statusOf(id)) === 'idle', 12000),
    `the late line never settled to idle: ${statuses(id)}`,
  )
  const all = statuses(id)
  assert.deepEqual(all.slice(all.indexOf('done') + 1), ['working', 'idle'])
  await close(id, ws)
})

test('a hook-less console that shows a question after a prompt stays needs until it is answered', async () => {
  const id = 'hd-ask'
  const ws = await board.open(id)
  await prompt(id, 'Start the job.')
  assert.ok(await board.until(() => board.received(id).includes('Start the job.\r'), 8000), 'the prompt never went in')
  // The stand-in reacts to the text alone: no Return, so this input starts no turn of its own.
  await board.api('POST', `/api/pty/${id}/input`, { data: 'SHOW_MENU' })
  assert.ok(await board.until(async () => (await statusOf(id)) === 'needs', 8000), `never needs: ${statuses(id)}`)
  await sleep(6000)
  assert.equal(await statusOf(id), 'needs')
  assert.ok(!statuses(id).includes('done'), `done while the question was open: ${statuses(id)}`)
  key(ws, '\r')
  assert.ok(await board.until(async () => (await statusOf(id)) === 'done', 8000), `never done after the answer: ${statuses(id)}`)
  await close(id, ws)
})

test('a hook-less console at done goes to idle on its next keystroke', async () => {
  const id = 'hd-key'
  const ws = await board.open(id)
  await prompt(id, 'Say hi.')
  assert.ok(await board.until(async () => (await statusOf(id)) === 'done', 8000), `never done: ${statuses(id)}`)
  const doneAt = statuses(id).lastIndexOf('done')
  key(ws, 'x')
  assert.ok(await board.until(() => statuses(id).length > doneAt + 1, 4000), 'no status after the keystroke')
  assert.equal(statuses(id)[doneAt + 1], 'idle')
  await close(id, ws)
})

test('a plain shell that runs a command and goes quiet reaches idle, never done', async () => {
  const id = 'hd-shell'
  const ws = await board.open(id, { agent: 'shell' })
  await waitForShell({ ws, id, tail: board.tail, assertAlive: board.fixture.assertAlive, diagnostics: board.fixture.diagnostics })
  // Past the attach's quiet second, in which output sets no status.
  await sleep(1500)
  assert.ok(await board.until(async () => (await statusOf(id)) === 'idle', 8000), `never idle: ${statuses(id)}`)
  // zsh draws the typed line with cursor moves (a wrap splits it), so only the output proves the command ran.
  key(ws, 'echo SHELL_$((6*7))')
  key(ws, '\r')
  assert.ok(
    await board.until(async () => (await board.tail(id)).includes('SHELL_42') && statuses(id).includes('working') && (await statusOf(id)) === 'idle', 10000),
    `the command never settled to idle: ${statuses(id)}; tail ${JSON.stringify((await board.tail(id)).slice(-300))}`,
  )
  assert.ok(statuses(id).includes('working'), "the shell's output was not counted")
  assert.ok(!statuses(id).includes('done'), `a plain shell reached done: ${statuses(id)}`)
  await close(id, ws)
})

test('a hook-less console at done that gets another prompt reaches done again', async () => {
  const id = 'hd-again'
  const ws = await board.open(id)
  await prompt(id, 'First.')
  assert.ok(await board.until(async () => (await statusOf(id)) === 'done', 8000), `never done: ${statuses(id)}`)
  await prompt(id, 'Second.')
  assert.ok(await board.until(() => statuses(id).filter((x) => x === 'done').length === 2, 10000), `never done again: ${statuses(id)}`)
  const all = statuses(id)
  const first = all.indexOf('done')
  assert.ok(all.slice(first + 1, all.lastIndexOf('done')).includes('working'), `no working between the two: ${all}`)
  await close(id, ws)
})

test('a hook-less turn interrupted with Esc ends idle, not done', async () => {
  const id = 'hd-esc'
  const ws = await board.open(id)
  await prompt(id, 'Long job. STAND_IN_REPLY')
  assert.ok(await board.until(() => board.received(id).includes('STAND_IN_REPLY\r'), 8000), 'the prompt never went in')
  key(ws, '\x1b')
  assert.ok(
    await board.until(async () => count(await board.tail(id), 'BUILD FAILED') === 3 && (await statusOf(id)) === 'idle', 12000),
    `the interrupted turn never settled to idle: ${statuses(id)}`,
  )
  assert.ok(!statuses(id).includes('done'), `an interrupted turn reached done: ${statuses(id)}`)
  await close(id, ws)
})

test('a hook-less turn interrupted with Ctrl+C ends idle, not done', async () => {
  const id = 'hd-ctrlc'
  const ws = await board.open(id)
  await prompt(id, 'Long job. STAND_IN_REPLY')
  assert.ok(await board.until(() => board.received(id).includes('STAND_IN_REPLY\r'), 8000), 'the prompt never went in')
  key(ws, '\x03')
  assert.ok(
    await board.until(async () => count(await board.tail(id), 'BUILD FAILED') === 3 && (await statusOf(id)) === 'idle', 12000),
    `the interrupted turn never settled to idle: ${statuses(id)}`,
  )
  assert.ok(!statuses(id).includes('done'), `an interrupted turn reached done: ${statuses(id)}`)
  await close(id, ws)
})

test('a hook-less turn stopped from the board ends idle, not done', async () => {
  const id = 'hd-stop'
  const ws = await board.open(id)
  await prompt(id, 'Long job. STAND_IN_REPLY')
  assert.ok(await board.until(() => board.received(id).includes('STAND_IN_REPLY\r'), 8000), 'the prompt never went in')
  await board.api('POST', `/api/pty/${id}/stop`, {})
  assert.ok(
    await board.until(async () => count(await board.tail(id), 'BUILD FAILED') === 3 && (await statusOf(id)) === 'idle', 12000),
    `the stopped turn never settled to idle: ${statuses(id)}`,
  )
  assert.ok(!statuses(id).includes('done'), `a stopped turn reached done: ${statuses(id)}`)
  await close(id, ws)
})

test('a Return typed in the terminal starts a turn that ends done', async () => {
  const id = 'hd-typed'
  const ws = await board.open(id)
  key(ws, 'hello')
  key(ws, '\r')
  assert.ok(await board.until(async () => (await statusOf(id)) === 'done', 8000), `never done: ${statuses(id)}`)
  await close(id, ws)
})

// A Return that sends nothing typed is no prompt: what it prints settles to idle.
test('a lone Return at a hook-less done with nothing typed ends idle, not done again', async () => {
  const id = 'hd-empty-return'
  const ws = await board.open(id)
  await prompt(id, 'Say hi.')
  assert.ok(await board.until(async () => (await statusOf(id)) === 'done', 8000), `never done: ${statuses(id)}`)
  const doneAt = statuses(id).length
  key(ws, '\r')
  assert.ok(
    await board.until(async () => statuses(id).slice(doneAt).includes('working') && (await statusOf(id)) === 'idle', 8000),
    `the Return's output never settled to idle: ${statuses(id)}`,
  )
  assert.ok(!statuses(id).slice(doneAt).includes('done'), `an empty Return reached done: ${statuses(id)}`)
  await close(id, ws)
})

test('a lone Return after text cleared with Esc ends idle, not done', async () => {
  const id = 'hd-esc-return'
  const ws = await board.open(id)
  key(ws, 'abc')
  key(ws, '\x1b')
  key(ws, '\r')
  assert.ok(
    await board.until(async () => statuses(id).includes('working') && (await statusOf(id)) === 'idle', 8000),
    `the Return's output never settled to idle: ${statuses(id)}`,
  )
  assert.ok(!statuses(id).includes('done'), `a Return after Esc reached done: ${statuses(id)}`)
  await close(id, ws)
})

test('a lone Return after a prompt sent text typed in the terminal ends idle, not done again', async () => {
  const id = 'hd-prompt-typed'
  const ws = await board.open(id)
  key(ws, 'abc')
  await prompt(id, 'Say hi.')
  assert.ok(await board.until(async () => (await statusOf(id)) === 'done', 8000), `never done: ${statuses(id)}`)
  const doneAt = statuses(id).length
  key(ws, '\r')
  assert.ok(
    await board.until(async () => statuses(id).slice(doneAt).includes('working') && (await statusOf(id)) === 'idle', 8000),
    `the Return's output never settled to idle: ${statuses(id)}`,
  )
  assert.ok(!statuses(id).slice(doneAt).includes('done'), `an empty Return reached done: ${statuses(id)}`)
  await close(id, ws)
})

test('a lone Return after a paste that ends in Return ends idle, not done', async () => {
  const id = 'hd-paste-return'
  const ws = await board.open(id)
  key(ws, 'abc\r')
  key(ws, '\r')
  assert.ok(
    await board.until(async () => statuses(id).includes('working') && (await statusOf(id)) === 'idle', 8000),
    `the Return's output never settled to idle: ${statuses(id)}`,
  )
  assert.ok(!statuses(id).includes('done'), `a Return after a paste reached done: ${statuses(id)}`)
  await close(id, ws)
})

// The terminal's own replies (here a focus report) are not typing.
test('a lone Return after a focus report at a hook-less done ends idle, not done again', async () => {
  const id = 'hd-focus-return'
  const ws = await board.open(id)
  await prompt(id, 'Say hi.')
  assert.ok(await board.until(async () => (await statusOf(id)) === 'done', 8000), `never done: ${statuses(id)}`)
  const doneAt = statuses(id).length
  key(ws, '\x1b[I')
  key(ws, '\r')
  assert.ok(
    await board.until(async () => statuses(id).slice(doneAt).includes('working') && (await statusOf(id)) === 'idle', 8000),
    `the Return's output never settled to idle: ${statuses(id)}`,
  )
  assert.ok(!statuses(id).slice(doneAt).includes('done'), `a Return after a focus report reached done: ${statuses(id)}`)
  await close(id, ws)
})

// Its newlines arrive as Returns inside the brackets, which send nothing.
test('a lone Return after a bracketed paste of two lines starts a turn that ends done', async () => {
  const id = 'hd-bracketed'
  const ws = await board.open(id)
  key(ws, '\x1b[200~line one\rline two\x1b[201~')
  key(ws, '\r')
  assert.ok(await board.until(async () => (await statusOf(id)) === 'done', 8000), `never done: ${statuses(id)}`)
  await close(id, ws)
})

test('a Return that answers a question shown at start ends idle, not done', async () => {
  const id = 'hd-start-ask'
  const cwd = path.join(board.home, 'asks-at-start')
  fs.mkdirSync(cwd)
  fs.writeFileSync(path.join(cwd, 'ask-at-start'), '')
  const ws = await board.open(id, { cwd })
  assert.ok(await board.until(async () => (await statusOf(id)) === 'needs', 8000), `never needs: ${statuses(id)}`)
  key(ws, '\r')
  assert.ok(await board.until(async () => (await statusOf(id)) === 'idle', 8000), `never idle: ${statuses(id)}`)
  assert.ok(!statuses(id).includes('done'), `answering the start question reached done: ${statuses(id)}`)
  await close(id, ws)
})

// A refusal ends the turn, so what the agent prints after it settles to idle.
for (const [id, where, answer] of [
  ['hd-refuse-board', 'on the board', async (askId) => assert.equal((await board.api('POST', '/api/pty/hd-refuse-board/choose', { askId, index: 0 })).status, 200)],
  ['hd-refuse-typed', 'in the terminal', async (_askId, ws) => key(ws, '\r')],
]) {
  test(`a hook-less turn whose question is refused ${where} ends idle, not done`, async () => {
    const ws = await board.open(id)
    await prompt(id, 'Start the job.')
    assert.ok(await board.until(() => board.received(id).includes('Start the job.\r'), 8000), 'the prompt never went in')
    await board.api('POST', `/api/pty/${id}/input`, { data: 'SHOW_REFUSAL_MENU' })
    const askId = parseAsk(REFUSAL_MENU).id
    assert.ok(await board.until(async () => (await board.sessions()).find((s) => s.id === id)?.ask?.id === askId, 8000), `never asked: ${statuses(id)}`)
    await answer(askId, ws)
    assert.ok(await board.until(async () => (await board.tail(id)).includes('ANSWERED'), 8000), 'the stand-in never got the answer')
    // The CLI redraws after the refusal: output, then quiet.
    await board.api('POST', `/api/pty/${id}/input`, { data: 'x' })
    assert.ok(await board.until(async () => (await statusOf(id)) === 'idle', 8000), `never idle: ${statuses(id)}`)
    await sleep(3500)
    assert.equal(await statusOf(id), 'idle')
    assert.ok(!statuses(id).includes('done'), `a refused turn reached done: ${statuses(id)}`)
    await close(id, ws)
  })
}
