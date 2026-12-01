// Proves when an output loop's window over its own turn opens and closes: from the fire until the
// console settles after the loop's prompt went in; for a hooked agent once its own turn ended, or a grace
// after a settle with no prompt submit. Also proves a done -> idle from the user's typing is no turn end
// for an idle loop.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const flush = () => new Promise((r) => setImmediate(r))

// One output loop on console `c1`; `prompts` holds every prompt sent: its text, its resolver, and the
// `wanted` the server's sendPrompt checks right before it types the prompt.
const turnFixture = async (t, { hooks = false, status = 'idle', submits = 0, refuse = false } = {}) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wheelhouse-loop-window-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  fs.writeFileSync(path.join(dir, 'loops.json'), '[]')
  const previousData = process.env.WHEELHOUSE_DATA
  let createLoops
  try {
    process.env.WHEELHOUSE_DATA = dir
    ;({ createLoops } = await import(`../server/loops.mjs?fixture=${encodeURIComponent(dir)}`))
  } finally {
    if (previousData === undefined) delete process.env.WHEELHOUSE_DATA
    else process.env.WHEELHOUSE_DATA = previousData
  }
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 })
  const consoleOf = (fields = {}) => ({ id: 'c1', agent: { cmd: 'x', hooks }, status, submits, cwd: '/w', lastInputAt: 0, paused: false, ...fields })
  const sessions = new Map([['c1', consoleOf()]])
  const prompts = []
  let calls = 0
  const sendPrompt = (_s, text, wanted) => {
    calls++
    if (refuse) throw new Error('refused')
    let resolve
    const sent = new Promise((r) => { resolve = r })
    prompts.push({ text, resolve, wanted })
    return sent
  }
  const manager = createLoops({ sessions, sendPrompt, broadcast: () => {}, run: async () => ({ code: 1, stdout: '' }) })
  const loop = manager.add({ instruction: 'Fix the build.', trigger: { type: 'output', pattern: 'BUILD FAILED' }, target: { ids: ['c1'] } })
  const s = () => sessions.get('c1')
  return {
    manager,
    loop,
    prompts,
    sessions,
    consoleOf,
    calls: () => calls,
    s,
    fire: async () => { manager.runNow(loop.id); await flush() },
    resolve: async (i, ok) => { prompts[i].resolve(ok); await flush() },
    setStatus: (st) => { const prev = s().status; s().status = st; manager.onStatus(s(), st, prev) }, // as the server's setStatus does
    output: async () => { manager.onOutput(s(), 'BUILD FAILED\r\n'); await flush() },
    tick: async (ms) => { t.mock.timers.tick(ms); await flush() },
  }
}

test("a hook-less console's own-turn output is ignored until it settles", async (t) => {
  const f = await turnFixture(t)
  await f.fire()
  f.setStatus('working')
  await f.resolve(0, true)
  await f.tick(3_000)
  await f.output()
  await f.tick(11_000)
  assert.equal(f.prompts.length, 1)
  f.setStatus('idle')
  await f.output()
  await f.tick(11_000)
  assert.equal(f.prompts.length, 2)
})

test("a hooked console keeps its loop quiet until the loop's own queued turn has ended", async (t) => {
  const f = await turnFixture(t, { hooks: true, status: 'working', submits: 1 })
  await f.fire()
  await f.resolve(0, true)
  f.setStatus('done') // the turn that was running before the loop's prompt
  await f.tick(1_000)
  f.s().submits = 2
  f.setStatus('working') // Claude takes the queued prompt right after that Stop
  await f.tick(2_000)
  await f.output()
  await f.tick(11_000)
  await f.output() // past the grace and the cooldown, still inside the loop's own turn
  assert.equal(f.prompts.length, 1)
  f.setStatus('done')
  await f.output()
  await f.tick(11_000)
  assert.equal(f.prompts.length, 2)
})

test('a hooked turn that ends before its prompt settles still closes the window', async (t) => {
  const f = await turnFixture(t, { hooks: true })
  await f.fire()
  f.s().submits = 1
  f.setStatus('working')
  f.setStatus('done')
  await f.resolve(0, true)
  await f.tick(3_000)
  await f.output()
  await f.tick(11_000)
  assert.equal(f.prompts.length, 2)
})

test('a withdrawn prompt leaves the console listened to', async (t) => {
  const f = await turnFixture(t)
  await f.fire()
  await f.resolve(0, false)
  await f.tick(3_000)
  await f.output()
  await f.tick(11_000)
  assert.equal(f.prompts.length, 2)
})

test('a prompt the console refuses opens no window', async (t) => {
  const f = await turnFixture(t, { refuse: true })
  t.mock.method(console, 'error', () => {}) // the engine logs each refused fire
  await f.fire()
  await f.tick(3_000)
  await f.output()
  await f.tick(11_000)
  assert.equal(f.calls(), 2)
})

test('a settle before the prompt goes in leaves the window open', async (t) => {
  const f = await turnFixture(t)
  await f.fire()
  f.setStatus('working')
  f.setStatus('idle') // a settle while the prompt is still held
  f.setStatus('working')
  await f.resolve(0, true)
  await f.tick(3_000)
  await f.output()
  await f.tick(11_000)
  assert.equal(f.prompts.length, 1)
})

test('a console restarted under the same id is not ignored by the old window', async (t) => {
  const f = await turnFixture(t)
  await f.fire()
  f.setStatus('working')
  await f.resolve(0, true)
  f.manager.onExit(f.s())
  f.sessions.set('c1', f.consoleOf())
  await f.tick(3_000)
  await f.output()
  await f.tick(11_000)
  assert.equal(f.prompts.length, 2)
})

test("a prompt taken ahead of the loop's own does not end the loop's window", async (t) => {
  const f = await turnFixture(t, { hooks: true })
  const b = f.manager.add({ instruction: 'Check the build.', trigger: { type: 'output', pattern: 'BUILD FAILED' }, target: { ids: ['c1'] } })
  const runsOfB = () => f.prompts.filter((p) => p.text === 'Check the build.').length
  await f.fire()
  f.manager.runNow(b.id)
  await flush()
  f.prompts[0].wanted() // the first loop's prompt is typed
  f.s().submits = 1
  f.setStatus('working') // and taken
  await f.resolve(0, true)
  f.prompts[1].wanted() // the second loop's prompt is typed while that turn runs, so Claude queues it
  await f.resolve(1, true)
  f.setStatus('done') // the first loop's turn ends
  f.s().submits = 2
  f.setStatus('working') // the second loop's own turn starts
  await f.tick(3_000)
  await f.output()
  await f.tick(11_000)
  assert.equal(runsOfB(), 1)
  f.setStatus('done')
  await f.output()
  await f.tick(11_000)
  assert.equal(runsOfB(), 2)
})

test("a hooked console's window closes a grace after a settle with no prompt submit", async (t) => {
  const f = await turnFixture(t, { hooks: true, status: 'working', submits: 1 })
  await f.fire()
  await f.resolve(0, true)
  f.setStatus('done') // Claude took the prompt into the running turn, so no prompt submit follows
  await f.tick(11_000)
  await f.output()
  assert.equal(f.prompts.length, 2)
})

test('a prompt submit within the grace keeps the window open until the next settle', async (t) => {
  const f = await turnFixture(t, { hooks: true, status: 'working', submits: 1 })
  await f.fire()
  await f.resolve(0, true)
  f.setStatus('done')
  await f.tick(2_000)
  f.s().submits = 2
  f.setStatus('working') // the loop's queued prompt starts its own turn
  await f.tick(9_000)
  await f.output()
  await f.tick(11_000)
  assert.equal(f.prompts.length, 1)
  f.setStatus('done')
  await f.output()
  assert.equal(f.prompts.length, 2)
})

test('typing into a hook-less console at done is no turn end for an idle loop', async (t) => {
  const f = await turnFixture(t, { status: 'done' })
  f.manager.add({ instruction: 'Next.', trigger: { type: 'idle' }, target: { ids: ['c1'] } })
  f.s().lastInputAt = Date.now()
  f.setStatus('idle')
  await f.tick(11_000)
  assert.equal(f.calls(), 0)
})

test('a hook-less settle just after a keystroke still ends a turn for an idle loop', async (t) => {
  const f = await turnFixture(t, { status: 'working' })
  f.manager.add({ instruction: 'Next.', trigger: { type: 'idle' }, target: { ids: ['c1'] } })
  f.s().lastInputAt = Date.now()
  f.setStatus('idle')
  await f.tick(11_000)
  assert.equal(f.calls(), 1)
})
