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
// Defaults for a child expected to start and stop cleanly, with load margin: spawn to announcement
// measured at most 369 ms and SIGTERM to close at most 171 ms, at a load average near 50 on 8 CPUs.
// A test that expects a timeout or forced cleanup passes its own short budget.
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
        fixture = await startServerFixture({ root: ROOT, home, shell: '/bin/sh', startupMs: 5000, stopMs: 600, killMs: 250,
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
  await assert.rejects(setup(t).start('setInterval(() => {}, 1000)', { reservePort: async () => port, startupMs: 180 }), /announcement|deadline|timed out/)
  assert.equal(hits, 0, 'health must never be requested before owned announcement')
})

test('a foreign healthy listener plus bind-failing child is rejected', async (t) => {
  const port = await listen(t)
  await assert.rejects(setup(t).start(childServer(), { reservePort: async () => port, maxAttempts: 1 }), /in use by another program/)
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
  await assert.rejects(setup(t).start(childServer(), { reservePort: async () => { attempts++; return port } }), /collision|attempt/)
  assert.equal(attempts, 3)
})

for (const [name, source, options] of [
  ['unrelated early exit', "console.error('unrelated failure'); process.exit(7)", {}],
  ['spawn error', '', { command: '/does/not/exist/wheelhouse-node' }],
]) test(`${name} does not retry`, async (t) => {
  let count = 0
  await assert.rejects(setup(t).start(source, { reservePort: async () => { count++; return 12345 }, ...options }), /exit|spawn|ENOENT/)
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
  await assert.rejects(setup(t).start(childServer(announcement), { startupMs: 180 }), /announcement|deadline|timed out/)
})

test('an overflowing partial line fails rather than manufacturing an announcement', async (t) => {
  await assert.rejects(setup(t).start(childServer("process.stdout.write('x'.repeat(70000) + line + '\\n')")), /overflow|line.*limit/)
})

test('death after announcement before health fails startup', async (t) => {
  await assert.rejects(setup(t).start("console.log('Wheelhouse server on http://127.0.0.1:' + process.env.PORT); process.exit(4)"), /exit/)
})

test('silent owned child startup is bounded and reaped', async (t) => {
  const begin = Date.now()
  let pid
  await assert.rejects(setup(t).start('setInterval(() => {}, 1000)', { startupMs: 180 }), (e) => {
    assert.match(e.message, /announcement|deadline|timed out/)
    pid = ownedPid(e)
    return true
  })
  assert.ok(Date.now() - begin < 1600)
  absent(pid)
})

test('a hung port reservation is included in the startup deadline', async (t) => {
  const begin = Date.now()
  await assert.rejects(setup(t).start('', { reservePort: () => new Promise(() => {}), startupMs: 80 }), /deadline|timed out/)
  assert.ok(Date.now() - begin < 800)
})

for (const [name, handler] of [
  ['stalled HTTP headers', ''],
  ['stalled HTTP body', "res.writeHead(200); res.write('[')"],
]) test(`${name} is bounded during startup`, async (t) => {
  const begin = Date.now()
  await assert.rejects(setup(t).start(childServer('console.log(line)', handler), { startupMs: 180 }), /deadline|timed out|HTTP/)
  assert.ok(Date.now() - begin < 1600)
})

test('fixture requests bound complete response-body consumption and preserve raw headers', async (t) => {
  const f = await setup(t).start(childServer('console.log(line)', `
    if (req.url === '/stall') { res.writeHead(200); res.write('['); return }
    res.end(JSON.stringify({ site: req.headers['sec-fetch-site'] ?? null }))
  `))
  assert.deepEqual(await (await f.request('GET', '/', undefined, { 'sec-fetch-site': 'cross-site' })).json(), { site: 'cross-site' })
  const begin = Date.now()
  await assert.rejects(f.request('GET', '/stall', undefined, {}, 1000), /timed out|deadline/)
  assert.ok(Date.now() - begin < 1800)
})

test('an explicit request budget permits an existing blocking MCP-style response', async (t) => {
  const f = await setup(t).start(childServer('console.log(line)', "if (req.url === '/blocking') setTimeout(() => res.end('result'), 1100); else res.end('[]')"))
  assert.equal(await (await f.request('POST', '/blocking', {}, {}, 2000)).text(), 'result')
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
  const f = await setup(t, true).start(childServer('console.log(line)', "res.end('[]')", "process.on('SIGTERM', () => {})"), { stopMs: 80, killMs: 250 })
  const begin = Date.now()
  await assert.rejects(f.stop(), /forced|SIGKILL/)
  assert.ok(Date.now() - begin < 1200)
  absent(f.pid)
  await assert.rejects(f.stop(), /forced|SIGKILL/)
})

test('partial startup with forced cleanup reports retained HOME and confirmed owned exit', async (t) => {
  const { home, start } = setup(t)
  let pid
  // sh ignores SIGTERM within milliseconds; a node child under load can still be booting at the
  // 180 ms deadline, and then dies to SIGTERM with no forced cleanup to test. exec keeps the pid.
  await assert.rejects(start(undefined, { command: '/bin/sh', args: ['-c', "trap '' TERM; exec sleep 1000"], startupMs: 180, stopMs: 80 }), (e) => {
    assert.match(e.message, /cleanup failed; HOME retained.*forced SIGKILL/s)
    pid = ownedPid(e)
    return true
  })
  assert.ok(fs.existsSync(home), 'failed cleanup must preserve the synthetic state')
  absent(pid)
  // This controlled child has no descendants, so the test can explicitly remove its own state.
  fs.rmSync(home, { recursive: true, force: true })
})

test('a prefixed collision diagnostic does not authorize a retry', async (t) => {
  let attempts = 0
  await assert.rejects(setup(t).start("console.error('prefix port ' + process.env.PORT + ' is in use by another program'); process.exit(1)", {
    reservePort: async () => { attempts++; return 12345 },
  }), /exit/)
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
