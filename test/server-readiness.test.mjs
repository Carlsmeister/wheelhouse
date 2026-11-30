import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { waitForMenu, waitForShell } from './helpers/server-readiness.mjs'

const ESC = '\x1b'
const DIAGNOSTICS = 'FIXTURE-DIAGNOSTICS pid=1'
const elapsed = async (fn) => { const t0 = Date.now(); await fn(); return Date.now() - t0 }

// A console as this fixture reaches it: ws.send(json, callback) types raw input into the PTY and
// tail(id) returns the raw buffer, prompt and echo included. A probe that runs is executed by a real
// /bin/sh, so these tests never restate the probe's format. shape() rewrites what the shell prints.
// slowStart: n models a shell that starts late, as under load: it reads nothing until n probes wait
// in its input, then runs one waiting line per tail read.
const fakeShell = ({ drop = 0, run = true, shape = (out) => out, hangSend = false, hangTail = false, slowStart = 0 } = {}) => {
  const sent = []
  const waiting = []
  let started = !slowStart
  let buf = `${ESC}[?2004h%${ESC}[0m `
  const execute = (d) => {
    const command = d.replace(/\r$/, '')
    buf += `${command}\r\n${ESC}[?2004l`
    if (run) buf += shape(execFileSync('/bin/sh', ['-c', command], { encoding: 'utf8' })).replace(/\n/g, `\r\n${ESC}[0m`)
    buf += `${ESC}[?2004h%${ESC}[0m `
  }
  const ws = {
    send(data, callback) {
      if (hangSend) return
      const { t, d } = JSON.parse(data)
      assert.equal(t, 'i')
      sent.push(d)
      if (sent.length > drop) waiting.push(d)
      if (!slowStart) while (waiting.length) execute(waiting.shift())
      callback()
    },
  }
  const tail = async (id) => {
    assert.equal(id, 't-fake')
    if (hangTail) return new Promise(() => {})
    started ||= waiting.length >= slowStart
    if (started && waiting.length) execute(waiting.shift())
    return buf
  }
  return { sent, waiting, args: (extra) => ({ ws, id: 't-fake', tail, assertAlive: () => {}, diagnostics: () => DIAGNOSTICS, ...extra }) }
}

test('ANSI-prefixed complete marker output makes the shell ready', async () => {
  const shell = fakeShell()
  await waitForShell(shell.args())
  assert.ok(shell.sent.length >= 1)
  const command = shell.sent[0].replace(/\r$/, '')
  const printed = execFileSync('/bin/sh', ['-c', command], { encoding: 'utf8' }).split('\n').filter(Boolean)
  assert.ok(printed.length > 0, 'the probe prints a marker')
  for (const line of printed) assert.ok(!command.includes(line), 'the sent command never holds the printed marker')
  const again = fakeShell()
  await waitForShell(again.args())
  assert.notEqual(again.sent[0], shell.sent[0], 'each wait uses its own marker')
})

test('a literal echoed probe command never makes the shell ready', async () => {
  const shell = fakeShell({ run: false })
  await assert.rejects(waitForShell(shell.args({ timeoutMs: 400 })), (e) => {
    assert.match(e.message, /timed out/)
    assert.match(e.message, /printf/, 'the last tail is reported')
    assert.ok(e.message.includes(DIAGNOSTICS))
    return true
  })
  assert.ok(shell.sent.length > 1, 'the probe is retried')
})

test('a marker embedded in a longer output line never makes the shell ready', async () => {
  const shell = fakeShell({ shape: (out) => out.split('\n').map((line) => line && `>${line}<`).join('\n') })
  await assert.rejects(waitForShell(shell.args({ timeoutMs: 400 })), /timed out/)
})

test('a dropped initial probe is retried until one runs', async () => {
  const shell = fakeShell({ drop: 2 })
  await waitForShell(shell.args())
  assert.ok(shell.sent.length >= 3)
  assert.equal(new Set(shell.sent).size, shell.sent.length, 'each retry carries its own marker')
})

// Under load the probes sent while the shell starts all run later. Returning at the first marker
// would let the rest run into the test's own input and output.
test('a slow-starting shell runs every probe it was sent before the wait returns', async () => {
  const shell = fakeShell({ slowStart: 4 })
  await waitForShell(shell.args())
  assert.equal(shell.waiting.length, 0, 'probe input is still waiting in the shell')
  assert.equal(shell.sent.length, 4, 'no probe is sent once one has run')
})

test('a shell that never executes times out within its deadline', async () => {
  const shell = fakeShell({ drop: Infinity })
  const ms = await elapsed(() => assert.rejects(waitForShell(shell.args({ timeoutMs: 400 })), /timed out[\s\S]*FIXTURE-DIAGNOSTICS/))
  assert.ok(ms >= 400 && ms < 4500, `took ${ms} ms`)
})

// A real tail takes time: the deadline can run out while it is in flight. That is still a readiness
// timeout, never a hung tail endpoint.
test('a never-executing shell behind a slow tail reports a readiness timeout', async () => {
  for (const timeoutMs of [400, 450, 548]) {
    const args = fakeShell({ run: false }).args({ timeoutMs })
    const tail = (id) => new Promise((r) => setTimeout(() => r(args.tail(id)), 20))
    await assert.rejects(waitForShell({ ...args, tail }), (e) => {
      assert.match(e.message, /readiness timed out[\s\S]*printf[\s\S]*FIXTURE-DIAGNOSTICS/)
      assert.doesNotMatch(e.message, /tail timed out/)
      return true
    })
  }
})

test('a dead server child fails the shell wait promptly', async () => {
  let checks = 0
  const assertAlive = () => { if (++checks > 1) throw new Error('owned child exited') }
  const shell = fakeShell({ run: false })
  const ms = await elapsed(() => assert.rejects(waitForShell(shell.args({ assertAlive })), /owned child exited/))
  assert.ok(ms < 4500, `took ${ms} ms`)
})

test('a hung tail callback is bounded by the shell deadline', async () => {
  const shell = fakeShell({ hangTail: true })
  const ms = await elapsed(() => assert.rejects(waitForShell(shell.args({ timeoutMs: 300 })), /timed out[\s\S]*FIXTURE-DIAGNOSTICS/))
  assert.ok(ms < 4000, `took ${ms} ms`)
})

test('a hung probe send is bounded by the shell deadline', async () => {
  const shell = fakeShell({ hangSend: true })
  const ms = await elapsed(() => assert.rejects(waitForShell(shell.args({ timeoutMs: 300 })), /timed out[\s\S]*FIXTURE-DIAGNOSTICS/))
  assert.ok(ms < 4000, `took ${ms} ms`)
})

// answer(askId, index) as the fixture posts it. Each scripted step is a status, an Error to throw or
// 'hang'; the last step repeats.
const fakeMenu = (...steps) => {
  const calls = []
  const answer = async (askId, index) => {
    calls.push([askId, index])
    const step = steps.length > 1 ? steps.shift() : steps[0]
    if (step === 'hang') return new Promise(() => {})
    if (step instanceof Error) throw step
    return new Response(null, { status: step })
  }
  return { calls, args: (extra) => ({ answer, askId: 'ask-1', assertAlive: () => {}, diagnostics: () => DIAGNOSTICS, ...extra }) }
}
// Index 9 is no option on the two-option menu: a probe can never choose one.
const onlyInvalidProbes = (calls) => {
  assert.ok(calls.length > 0)
  for (const call of calls) assert.deepEqual(call, ['ask-1', 9])
}

test('a menu is ready once the server refuses the invalid index after seeing the question', async () => {
  const menu = fakeMenu(409, 409, 400)
  await waitForMenu(menu.args())
  assert.equal(menu.calls.length, 3, '409 is pending, only 400 is ready')
  onlyInvalidProbes(menu.calls)
})

test('a menu the server never sees times out with its last status', async () => {
  const menu = fakeMenu(409)
  const ms = await elapsed(() => assert.rejects(waitForMenu(menu.args({ timeoutMs: 400 })), /timed out[\s\S]*409[\s\S]*FIXTURE-DIAGNOSTICS/))
  assert.ok(ms >= 400 && ms < 4500, `took ${ms} ms`)
  assert.ok(menu.calls.length > 1, 'pending is polled again')
  onlyInvalidProbes(menu.calls)
})

for (const [name, step, pattern] of [
  ['a 404', 404, /404/],
  ['a 500', 500, /500/],
  ['a request error', new Error('HTTP POST /api/pty/choose-1/choose: socket hang up'), /socket hang up/],
]) {
  test(`${name} fails the menu wait promptly`, async () => {
    const menu = fakeMenu(step)
    const ms = await elapsed(() => assert.rejects(waitForMenu(menu.args()), (e) => {
      assert.match(e.message, pattern)
      assert.ok(e.message.includes(DIAGNOSTICS))
      return true
    }))
    assert.ok(ms < 3000, `took ${ms} ms`)
    assert.equal(menu.calls.length, 1)
    onlyInvalidProbes(menu.calls)
  })
}

test('a menu answer still in flight at the deadline reports a readiness timeout', async () => {
  const args = fakeMenu(409).args({ timeoutMs: 100 })
  const answer = (askId, index) => new Promise((r) => setTimeout(() => r(args.answer(askId, index)), 300))
  await assert.rejects(waitForMenu({ ...args, answer }), (e) => {
    assert.match(e.message, /readiness timed out[\s\S]*FIXTURE-DIAGNOSTICS/)
    assert.doesNotMatch(e.message, /answer timed out/)
    return true
  })
})

test('a dead server child fails the menu wait promptly', async () => {
  let checks = 0
  const assertAlive = () => { if (++checks > 1) throw new Error('owned child exited') }
  const menu = fakeMenu(409)
  const ms = await elapsed(() => assert.rejects(waitForMenu(menu.args({ assertAlive })), /owned child exited/))
  assert.ok(ms < 3000, `took ${ms} ms`)
  onlyInvalidProbes(menu.calls)
})

test('a hung answer callback is bounded by the menu deadline', async () => {
  const menu = fakeMenu('hang')
  const ms = await elapsed(() => assert.rejects(waitForMenu(menu.args({ timeoutMs: 300 })), /timed out[\s\S]*FIXTURE-DIAGNOSTICS/))
  assert.ok(ms < 4000, `took ${ms} ms`)
  onlyInvalidProbes(menu.calls)
})
