import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { startServerFixture } from './helpers/server-fixture.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const listen = async (t, handler = (_req, res) => res.end('[]')) => {
  const server = http.createServer(handler)
  t.after(() => { server.closeAllConnections(); return new Promise((r) => server.close(r)) })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return server.address().port
}
const childServer = (announcement = 'console.log(line)', handler = "res.end('[]')", extra = '') => `
  const http = require('node:http'); const port = Number(process.env.PORT);
  const line = 'Wheelhouse server on http://127.0.0.1:' + port;
  const server = http.createServer((req, res) => { ${handler} });
  server.on('error', e => { console.error(e.code === 'EADDRINUSE' ? 'port ' + port + ' is in use by another program' : e); process.exit(1) });
  server.listen(port, '127.0.0.1', () => { ${announcement} }); ${extra}
`
const absent = (pid) => assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
// The owned child's pid as the fixture reports it. Read from the error, not from the child: under
// load a child can be reaped before it runs a line.
const ownedPid = (e) => Number(/pid=(\d+)/.exec(e.message)[1])
// Every diagnostics block carries attempt= and exit= metadata, so a failure test pins the cause on the
// message's first line, and proves its path was reached from the captured output or elapsed time.
// A mismatch prints the whole message, so pid, exit and the child's output show why.
const cause = (pattern, check = () => {}) => (e) => { assert.match(e.message.split('\n', 1)[0], pattern, `unexpected startup cause:\n${e.message}`); check(e); return true }
// A budget for a test that expects a timeout after the child spoke or armed itself. It must outlast
// the stub's own boot: at most 154 ms measured under full-suite load, but loaded suites also left a
// process unscheduled for over 1 s, and 1 s budgets failed with the stub still silent. 3 s covers a
// 1.5 s stall twice over.
const SPOKEN_MS = 3000
// Slack on an elapsed-time bound, for a test process or child left unscheduled. Loaded suites ran
// single steps about 1 s late (a 1 s deadline reported at 1953 ms, an 80 ms grace at 925 ms); 3 s
// is twice a 1.5 s stall. Each bound plus this slack stays below the default it must rule out.
const LATE_MS = 3000
// A child expected to start and stop cleanly gets the fixture's own budgets (30 s startup, 5 s
// SIGTERM grace, 2 s SIGKILL). Under full-suite load SIGTERM to exit took at most 194 ms, but loaded
// suites left processes unscheduled for over 1 s, and a 600 ms grace forced the cleanup of a child
// that was exiting. A test that expects a timeout or forced cleanup shortens only that step's budget.
// Keep the 30 s startup: the death test's bound (SPOKEN_MS + LATE_MS) must sit below it.
const setup = (t, allowForced = false) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wheelhouse-fixture-test-'))
  let fixture
  let retainHome = false
  t.after(async () => {
    if (fixture) {
      if (allowForced) { await assert.rejects(fixture.stop(), /forced/); absent(fixture.pid) }
      else await fixture.stop()
    }
    if (!retainHome) fs.rmSync(home, { recursive: true, force: true })
  })
  return {
    home,
    start: async (source, options = {}) => {
      try {
        fixture = await startServerFixture({ root: ROOT, home, shell: '/bin/sh',
          ...(source === undefined ? {} : { args: ['-e', source] }), ...options })
      } catch (e) { retainHome = e.message.includes('HOME retained'); throw e }
      return fixture
    },
  }
}

test('owned exact announcement and health produce a usable fixture', async (t) => {
  const f = await setup(t).start(childServer())
  assert.ok(f.port > 0)
  assert.equal(f.base, `http://127.0.0.1:${f.port}`)
  assert.deepEqual(await (await f.request('GET', '/api/sessions')).json(), [])
  f.assertAlive()
  await f.stop()
  absent(f.pid)
  assert.throws(() => f.assertAlive(), /exit/)
})

test('a foreign healthy listener cannot make a silent owned child ready', async (t) => {
  let hits = 0
  const port = await listen(t, (_req, res) => { hits++; res.end('[]') })
  await assert.rejects(setup(t).start('setInterval(() => {}, 1000)', { reservePort: async () => port, startupMs: 180 }), cause(/^startup failed: owned announcement deadline timed out$/))
  assert.equal(hits, 0, 'health must never be requested before owned announcement')
})

test('a foreign healthy listener plus bind-failing child is rejected', async (t) => {
  const port = await listen(t)
  await assert.rejects(setup(t).start(childServer(), { reservePort: async () => port, maxAttempts: 1 }),
    cause(/^startup collision attempts exhausted$/, (e) => assert.match(e.message, /in use by another program/)))
})

test('a confirmed first-candidate collision retries a distinct endpoint', async (t) => {
  const occupied = await listen(t)
  let count = 0
  const f = await setup(t).start(childServer(), { reservePort: async () => {
    count++
    if (count === 1) return occupied
    const s = http.createServer()
    await new Promise((r) => s.listen(0, '127.0.0.1', r))
    const port = s.address().port
    await new Promise((r) => s.close(r))
    return port
  } })
  assert.equal(count, 2)
  assert.notEqual(f.port, occupied)
  assert.match(f.diagnostics(), /attempt=1.*exit=1/s)
})

test('three confirmed collisions exhaust without a fourth attempt', async (t) => {
  const port = await listen(t)
  let attempts = 0
  await assert.rejects(setup(t).start(childServer(), { reservePort: async () => { attempts++; return port } }), cause(/^startup collision attempts exhausted$/))
  assert.equal(attempts, 3)
})

for (const [name, source, options, expected] of [
  ['unrelated early exit', "process.stderr.write('unrelated failure\\n', () => process.exit(7))", {}, /^startup failed: owned child exited$/],
  ['spawn error', '', { command: '/does/not/exist/wheelhouse-node' }, /^startup failed: spawn error: .*ENOENT$/],
]) test(`${name} does not retry`, async (t) => {
  let count = 0
  await assert.rejects(setup(t).start(source, { reservePort: async () => { count++; return 12345 }, ...options }),
    cause(expected, (e) => { if (!options.command) assert.match(e.message, /exit=7 .*unrelated failure/s) }))
  assert.equal(count, 1)
})

test('split exact CRLF announcement is accumulated independently of diagnostics', async (t) => {
  const f = await setup(t).start(childServer("process.stdout.write('noise\\n'.repeat(15000)); process.stdout.write(line.slice(0, 12)); setTimeout(() => process.stdout.write(line.slice(12) + '\\r\\n'), 20)"))
  assert.equal((await f.request('GET', '/')).status, 200)
  assert.match(f.diagnostics(), /truncated/)
  assert.ok(Buffer.byteLength(f.diagnostics()) < 68000)
  assert.match(f.diagnostics(), /pid=\d+.*endpoint=http.*attempt=1.*exit=running/s)
})

for (const [name, announcement] of [
  ['wrong port', "console.log(line + '1')"],
  ['prefix', "console.log('prefix ' + line)"],
  ['partial line', 'process.stdout.write(line)'],
]) test(`${name} is not an owned listen announcement`, async (t) => {
  // The child must have printed its near-miss, or a slow boot would pass on the deadline alone.
  await assert.rejects(setup(t).start(childServer(announcement), { startupMs: SPOKEN_MS }),
    cause(/^startup failed: owned announcement deadline timed out$/, (e) => assert.match(e.message, /stdout:\n.*Wheelhouse server on http/)))
})

test('an overflowing partial line fails rather than manufacturing an announcement', async (t) => {
  await assert.rejects(setup(t).start(childServer("process.stdout.write('x'.repeat(70000) + line + '\\n')")),
    cause(/^startup failed: startup output line limit overflow$/))
})

test('an overflowing stderr line after startup does not fail later requests', async (t) => {
  const f = await setup(t).start(childServer('console.log(line)', "if (req.url === '/spew') process.stderr.write('x'.repeat(70000), () => res.end('ok')); else res.end('[]')"))
  // Proceed only once the fixture has read past the line limit; the line ends without a newline.
  await f.request('GET', '/spew')
  for (const begin = Date.now(); !f.diagnostics().includes('stderr [truncated]');) {
    assert.ok(Date.now() - begin < LATE_MS, 'the long stderr line never reached the fixture')
    await new Promise((r) => setTimeout(r, 10))
  }
  assert.deepEqual(await (await f.request('GET', '/api/sessions')).json(), [])
  f.assertAlive()
})

test('death after announcement before health fails startup', async (t) => {
  // The child dies on the first health probe, so the health loop alone must notice, well before
  // the 30 s startup budget; a loop that ignores liveness reports the deadline instead.
  const begin = Date.now()
  await assert.rejects(setup(t).start(childServer('console.log(line)', "process.stderr.write('health probe\\n', () => process.exit(4))")),
    cause(/^startup failed: owned child exited$/, (e) => assert.match(e.message, /exit=4 .*health probe/s)))
  // SPOKEN_MS here is a boot allowance, not a budget passed to the fixture. The bound proves
  // liveness only while it stays below setup's 30 s startup deadline; a 5 s deadline would sit below this bound.
  assert.ok(Date.now() - begin < SPOKEN_MS + LATE_MS)
})

test('silent owned child startup is bounded and reaped', async (t) => {
  const begin = Date.now()
  let pid
  await assert.rejects(setup(t).start('setInterval(() => {}, 1000)', { startupMs: 180 }),
    cause(/^startup failed: owned announcement deadline timed out$/, (e) => { pid = ownedPid(e) }))
  assert.ok(Date.now() - begin < 180 + LATE_MS)
  absent(pid)
})

test('a hung port reservation is included in the startup deadline', async (t) => {
  const begin = Date.now()
  await assert.rejects(setup(t).start('', { reservePort: () => new Promise(() => {}), startupMs: 80 }), cause(/^port reservation timed out$/))
  assert.ok(Date.now() - begin < 80 + LATE_MS)
})

for (const [name, handler] of [
  ['stalled HTTP headers', ''],
  ['stalled HTTP body', "res.writeHead(200); res.write('[')"],
]) test(`${name} is bounded during startup`, async (t) => {
  const begin = Date.now()
  await assert.rejects(setup(t).start(childServer('console.log(line)', "process.stderr.write('health probe\\n');" + handler), { startupMs: SPOKEN_MS }),
    cause(/^startup failed: HTTP health startup deadline timed out$/, (e) => assert.match(e.message, /health probe/)))
  // A probe bounded only by the 10 s ordinary request budget would overrun this.
  assert.ok(Date.now() - begin < SPOKEN_MS + LATE_MS)
})

test('fixture requests bound complete response-body consumption and preserve raw headers', async (t) => {
  const f = await setup(t).start(childServer('console.log(line)', `
    if (req.url === '/stall') { res.writeHead(200); res.write('['); return }
    res.end(JSON.stringify({ site: req.headers['sec-fetch-site'] ?? null }))
  `))
  assert.deepEqual(await (await f.request('GET', '/', undefined, { 'sec-fetch-site': 'cross-site' })).json(), { site: 'cross-site' })
  const begin = Date.now()
  await assert.rejects(f.request('GET', '/stall', undefined, {}, 1000), /timed out|deadline/)
  assert.ok(Date.now() - begin < 1000 + LATE_MS, 'the explicit 1 s budget, not the 10 s default, must end the stall')
})

test('an explicit request budget permits an existing blocking MCP-style response', async (t) => {
  const f = await setup(t).start(childServer('console.log(line)', "if (req.url === '/blocking') setTimeout(() => res.end('result'), 1100); else res.end('[]')"))
  // 1100 ms is past the 1 s startup-probe cap; the 4 s budget leaves a stalled exchange 2.9 s.
  assert.equal(await (await f.request('POST', '/blocking', {}, {}, 4000)).text(), 'result')
})

test('repeated stop calls share graceful cleanup and work after an earlier exit', async (t) => {
  const f = await setup(t).start(childServer('console.log(line)', "if (req.url === '/exit') { res.end('bye'); setTimeout(() => process.exit(0), 10) } else res.end('[]')"))
  await f.request('GET', '/exit')
  await new Promise((r) => setTimeout(r, 60))
  const one = f.stop()
  assert.equal(one, f.stop())
  await one
  absent(f.pid)
})

test('forced shutdown is bounded and rejects even after SIGKILL confirms exit', async (t) => {
  const f = await setup(t, true).start(childServer('console.log(line)', "res.end('[]')", "process.on('SIGTERM', () => {})"), { stopMs: 80 })
  const begin = Date.now()
  // Only the confirmed path: a SIGKILL whose exit was never observed reports `SIGKILL exit timed out`.
  await assert.rejects(f.stop(), /forced SIGKILL cleanup/)
  assert.ok(Date.now() - begin < 80 + LATE_MS, 'the 80 ms grace, not the 5 s default, must end SIGTERM')
  absent(f.pid)
  await assert.rejects(f.stop(), /forced|SIGKILL/)
})

test('partial startup with forced cleanup reports retained HOME and confirmed owned exit', async (t) => {
  const { home, start } = setup(t)
  let pid
  // sh ignores SIGTERM within milliseconds (at most 29 ms measured under load), but a stalled sh can
  // still be unarmed at a short deadline and then dies to SIGTERM with no forced cleanup to test, as
  // at 180 ms in a concurrent run. SPOKEN_MS outlasts that. exec keeps the pid.
  // The startup cause leads; the failed cleanup is appended to it, never in its place.
  await assert.rejects(start(undefined, { command: '/bin/sh', args: ['-c', "trap '' TERM; exec sleep 1000"], startupMs: SPOKEN_MS, stopMs: 80 }),
    cause(/^startup failed: owned announcement deadline timed out; cleanup failed; HOME retained: forced SIGKILL/, (e) => { pid = ownedPid(e) }))
  assert.ok(fs.existsSync(home), 'failed cleanup must preserve the synthetic state')
  absent(pid)
  // This controlled child has no descendants, so the test can explicitly remove its own state.
  fs.rmSync(home, { recursive: true, force: true })
})

test('a prefixed collision diagnostic does not authorize a retry', async (t) => {
  let attempts = 0
  await assert.rejects(setup(t).start("process.stderr.write('prefix port ' + process.env.PORT + ' is in use by another program\\n', () => process.exit(1))", {
    reservePort: async () => { attempts++; return 12345 },
  }), cause(/^startup failed: owned child exited$/, (e) => assert.match(e.message, /exit=1 .*stderr:\nprefix port 12345 is in use/s)))
  assert.equal(attempts, 1)
})

test('selected environment values are isolated without mutating the parent', async (t) => {
  const keys = ['WHEELHOUSE_DATA', 'NODE_ENV', 'ZDOTDIR']
  const original = Object.fromEntries(keys.map((k) => [k, process.env[k]]))
  t.after(() => { for (const k of keys) original[k] === undefined ? delete process.env[k] : process.env[k] = original[k] })
  process.env.WHEELHOUSE_DATA = '/poison-board'
  process.env.NODE_ENV = 'production'
  process.env.ZDOTDIR = '/poison-shell'
  const { home, start } = setup(t)
  const f = await start(childServer('console.log(line)', "res.end(JSON.stringify({ data: process.env.WHEELHOUSE_DATA, mode: process.env.NODE_ENV ?? null, zdot: process.env.ZDOTDIR }))"))
  assert.deepEqual(await (await f.request('GET', '/')).json(), { data: path.join(home, '.wheelhouse'), mode: null, zdot: home })
  assert.equal(process.env.WHEELHOUSE_DATA, '/poison-board')
  assert.equal(process.env.NODE_ENV, 'production')
  assert.equal(process.env.ZDOTDIR, '/poison-shell')
})

test('real backend announces its owned endpoint and exits before HOME removal', async (t) => {
  const f = await setup(t).start(undefined, { startupMs: 10000, stopMs: 5000, killMs: 2000 })
  assert.deepEqual(await (await f.request('GET', '/api/sessions')).json(), [])
  assert.ok(fs.existsSync(path.join(f.home, '.wheelhouse')))
  await f.stop()
  absent(f.pid)
})
