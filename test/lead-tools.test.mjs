// A lead's team tools at /mcp: who reaches them, with which address, and what a lead does with them.
// The agent CLIs are stand-ins that record the arguments the server started them with.
import { test, before, after, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import WebSocket from 'ws'
import { startBoard } from './helpers/stand-in-agent.mjs'
import { AGENTS } from '../shared/agents.js'

const ORIGIN = 'http://localhost:5173'
const CLAUDE = `#!/bin/sh
# claude: records its argv, then stays open like an interactive CLI
printf '%s\\0' "$@" > "<rec>/$WHEELHOUSE_ID"
exec cat > /dev/null
`
const CODEX = `#!/bin/sh
# codex: records its argv, says it is ready, answers a line containing "ping"
printf '%s\\0' "$@" > "<rec>/$WHEELHOUSE_ID"
echo 'stand-in agent ready'
while IFS= read -r line; do
  case "$line" in *ping*) echo "PONG_$((40 + 2))" ;; esac
done
`

let board, rec
const feeds = new Set()
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

before(async () => {
  // The stand-ins reach PATH through .zshrc, so this file needs zsh, which CI's macOS runner has.
  board = await startBoard()
  rec = path.join(board.home, 'argv')
  fs.mkdirSync(rec)
  const bin = path.join(board.home, 'stand-in', 'bin')
  fs.writeFileSync(path.join(bin, 'claude'), CLAUDE.replace('<rec>', rec), { mode: 0o755 })
  fs.writeFileSync(path.join(bin, 'codex'), CODEX.replace('<rec>', rec), { mode: 0o755 })
})

// A failed test still leaves the next one a clean board.
afterEach(async () => {
  for (const feed of feeds) await feed.close()
  for (const s of await board.sessions()) await closeConsole(s.id)
})

after(async () => {
  await board?.stop()
})

const openConsole = async (id, agent, { lead, yolo, helpersYolo } = {}) => {
  fs.rmSync(path.join(rec, id), { force: true })
  const flags = `${lead ? '&lead=1' : ''}${yolo ? '&yolo=1' : ''}${helpersYolo ? '&helpersYolo=1' : ''}`
  const ws = new WebSocket(`ws://127.0.0.1:${board.fixture.port}/ws/pty?id=${id}&agent=${agent}&cwd=${encodeURIComponent(board.home)}&cols=80&rows=24${flags}`, { origin: ORIGIN })
  await new Promise((resolve, reject) => {
    ws.on('open', resolve)
    ws.on('error', reject)
  })
  return ws
}

const argv = async (id) => {
  const file = path.join(rec, id)
  const t0 = Date.now()
  while (Date.now() - t0 < 15000) {
    const raw = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''
    if (raw.endsWith('\0')) return raw.slice(0, -1).split('\0')
    await sleep(100)
  }
  throw new Error(`${id} never recorded its arguments\n${board.fixture.diagnostics()}`)
}

const flagValue = (args, flag) => args[args.indexOf(flag) + 1]
const teamUrl = async (id) => JSON.parse(flagValue(await argv(id), '--mcp-config')).mcpServers.wheelhouse.url
const teamPath = async (id) => new URL(await teamUrl(id)).pathname
const secretOf = async (id) => (await teamPath(id)).split('/')[3]

const rpc = (path, body, ms) => {
  // These tools wait for a helper's startup or its result before replying.
  const waiting = body.method === 'tools/call' && ['create_helper', 'wait_for_helpers'].includes(body.params?.name)
  return board.fixture.request('POST', path, { jsonrpc: '2.0', ...body }, {}, ms ?? (waiting ? 20000 : undefined))
}
const call = async (path, name, args = {}) => (await (await rpc(path, { id: 1, method: 'tools/call', params: { name, arguments: args } })).json()).result

const events = async () => {
  const ws = new WebSocket(`ws://127.0.0.1:${board.fixture.port}/ws/events`, { origin: ORIGIN })
  const seen = []
  ws.on('message', (m) => seen.push(JSON.parse(String(m))))
  await new Promise((resolve, reject) => {
    ws.on('open', resolve)
    ws.on('error', reject)
  })
  const closed = new Promise((r) => ws.once('close', r))
  const feed = { seen, close: () => (feeds.delete(feed), ws.close(), closed) }
  feeds.add(feed)
  return feed
}

const closeConsole = async (id) => {
  await board.api('DELETE', `/api/pty/${id}`)
  assert.ok(await board.until(async () => !(await board.sessions()).some((s) => s.id === id), 15000), `${id} is still running`)
}

const INITIALIZE = { id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }
const FORBIDDEN = [403, { error: 'forbidden' }]
const answer = async (res) => [res.status, await res.json()]

test('a lead is started with its own secret in its team-tools address', async () => {
  const feed = await events()
  await openConsole('l-a', 'claude', { lead: true, yolo: true })
  await openConsole('l-b', 'claude', { lead: true })
  await openConsole('c-plain', 'claude')

  const a = await argv('l-a')
  const config = JSON.parse(flagValue(a, '--mcp-config'))
  assert.deepEqual(Object.keys(config.mcpServers), ['wheelhouse'])
  assert.equal(config.mcpServers.wheelhouse.type, 'http')
  assert.match(config.mcpServers.wheelhouse.url, new RegExp(`^http://127\\.0\\.0\\.1:${board.fixture.port}/mcp/l-a/[0-9a-f]{64}$`))
  assert.equal(flagValue(a, '--allowedTools'), 'mcp__wheelhouse')
  assert.match(flagValue(a, '--append-system-prompt'), /You are the lead/)
  assert.ok(a.includes('--dangerously-skip-permissions'))

  const S = await secretOf('l-a')
  const T = await secretOf('l-b')
  assert.notEqual(T, S)

  const plain = await argv('c-plain')
  assert.ok(!plain.includes('--mcp-config'))
  assert.ok(!plain.includes('--allowedTools'))
  assert.ok(!plain.some((x) => x.includes('You are the lead')))

  const shown = [await (await board.api('GET', '/api/sessions')).text(), ...feed.seen.map((e) => JSON.stringify(e))]
  for (const text of shown) for (const secret of [S, T]) assert.ok(!text.includes(secret), 'a secret is never shown')

  for (const id of ['l-a', 'l-b', 'c-plain']) await closeConsole(id)
  await feed.close()
})

test('team tools refuse every console that is not a lead', async () => {
  await openConsole('l-a', 'claude', { lead: true })
  await openConsole('s-lead', 'shell', { lead: true })
  await openConsole('c-plain', 'claude')
  await openConsole('x-lead', 'codex', { lead: true })
  const S = await secretOf('l-a')
  await argv('c-plain') // both CLIs have started
  const running = (await board.sessions()).map((s) => s.id)
  for (const id of ['s-lead', 'c-plain', 'x-lead']) assert.ok(running.includes(id), `${id} is running`)

  for (const id of ['s-lead', 'c-plain', 'x-lead', 'nobody']) {
    for (const path of [`/mcp/${id}`, `/mcp/${id}/${S}`]) {
      assert.deepEqual(await answer(await rpc(path, INITIALIZE)), FORBIDDEN, `${path} initialize`)
      assert.deepEqual(await answer(await rpc(path, { id: 2, method: 'tools/list' })), FORBIDDEN, `${path} tools/list`)
      assert.deepEqual(await answer(await rpc(path, { id: 3, method: 'tools/call', params: { name: 'list_helpers', arguments: {} } })), FORBIDDEN, `${path} tools/call`)
    }
  }
  assert.ok(!(await argv('x-lead')).includes('--mcp-config'))

  for (const id of ['l-a', 's-lead', 'c-plain', 'x-lead']) await closeConsole(id)
})

test("a lead's team tools answer only with its own secret", async () => {
  await openConsole('l-a', 'claude', { lead: true })
  await openConsole('l-b', 'claude', { lead: true })
  const S = await secretOf('l-a')
  const T = await secretOf('l-b')

  for (const path of ['/mcp/l-a', `/mcp/l-a/${'0'.repeat(64)}`, `/mcp/l-a/${T}`, '/mcp/l-a/x', `/mcp/l-a/${S}/x`]) {
    assert.equal((await rpc(path, INITIALIZE)).status, 403, path)
  }
  assert.equal((await board.api('GET', '/mcp/l-a')).status, 403)
  assert.equal((await board.api('GET', `/mcp/l-a/${S}`)).status, 405)
  assert.equal((await board.api('POST', '/mcp/l-a', JSON.stringify(INITIALIZE), { 'content-type': 'text/plain' })).status, 415)

  const own = `/mcp/l-a/${S}`
  const init = await rpc(own, INITIALIZE)
  assert.equal(init.status, 200)
  assert.equal((await init.json()).result.serverInfo.name, 'wheelhouse')
  assert.equal((await rpc(own, { method: 'notifications/initialized' })).status, 202)
  const tools = (await (await rpc(own, { id: 2, method: 'tools/list' })).json()).result.tools
  assert.deepEqual(tools.map((t) => t.name).sort(), ['create_helper', 'list_helpers', 'message_helper', 'wait_for_helpers'])
  assert.equal((await call(own, 'list_helpers')).content[0].text, 'No helpers yet.')
  // an unknown method with the right secret gets a JSON-RPC method-not-found reply
  const missing = await rpc(own, { id: 1, method: 'synthetic-missing-method' })
  assert.equal(missing.status, 200)
  assert.deepEqual(await missing.json(), { jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'unknown method synthetic-missing-method' } })
  const batch = [{ jsonrpc: '2.0', ...INITIALIZE }, { jsonrpc: '2.0', id: 2, method: 'tools/list' }]
  const both = await board.api('POST', own, batch)
  assert.equal(both.status, 200)
  assert.equal((await both.json()).length, 2)
  assert.equal((await board.api('POST', '/mcp/l-a', batch)).status, 403)
  assert.deepEqual(await answer(await board.api('POST', own, 'x'.repeat(1024 * 1024 + 1))), [413, { error: 'request body is larger than the 1 MB limit' }])

  await closeConsole('l-a')
  await openConsole('l-a', 'claude', { lead: true })
  const fresh = await secretOf('l-a')
  assert.equal((await rpc(own, INITIALIZE)).status, 403, 'the old secret died with its console')
  assert.notEqual(fresh, S)
  assert.equal((await rpc(`/mcp/l-a/${fresh}`, INITIALIZE)).status, 200)

  for (const id of ['l-a', 'l-b']) await closeConsole(id)
})

test('a lead creates a helper that runs an agent CLI, gives it work and gets its answer back', { timeout: 30000 }, async () => {
  await openConsole('l-y', 'claude', { lead: true, yolo: true })
  const P = await teamPath('l-y')

  const unseen = await call(P, 'create_helper', { name: 'Echo', task: 'ping', agent: 'codex' })
  assert.ok(unseen.isError && /window is closed/.test(unseen.content[0].text), 'with no window open nobody would see the helper')

  const feed = await events()
  const made = await call(P, 'create_helper', { name: 'Echo', task: 'ping', agent: 'codex' })
  assert.ok(!made.isError, made.content[0].text)
  const helper = feed.seen.find((e) => e.type === 'helper')
  assert.deepEqual([helper?.parent, helper?.name, helper?.agent, helper?.yolo], ['l-y', 'Echo', 'codex', false], 'the board is told where to draw it')
  assert.ok(!(await argv(helper.id)).includes('--dangerously-bypass-approvals-and-sandbox'), 'a YOLO lead alone does not make its helpers YOLO')
  assert.match((await call(P, 'wait_for_helpers', { timeout_seconds: 15 })).content[0].text, /^Echo: idle[\s\S]*PONG_42/)

  // A helper with neither hooks nor notices has only the estimated Done, which the helper reports as finished.
  const plain = await call(P, 'create_helper', { name: 'Plain', task: 'ping', agent: 'gemini' })
  assert.ok(!plain.isError, plain.content[0].text)
  const plainHelper = feed.seen.find((e) => e.type === 'helper' && e.name === 'Plain')
  assert.match((await call(P, 'wait_for_helpers', { timeout_seconds: 15 })).content[0].text, /Plain: finished/)
  assert.ok((await call(P, 'message_helper', { name: 'Nobody', text: 'hi' })).isError)
  assert.equal((await rpc(`/mcp/${helper.id}`, INITIALIZE)).status, 403)

  // After the wait: the stand-in claude sends no Stop hook, so it stays `working`.
  const second = call(P, 'create_helper', { name: 'Second', task: 'ping', agent: 'claude' })
  assert.ok(await board.until(() => feed.seen.some((e) => e.type === 'helper' && e.name === 'Second'), 15000))
  const claudeHelper = feed.seen.find((e) => e.type === 'helper' && e.name === 'Second')
  await board.api('POST', `/api/hook/${claudeHelper.id}/SessionStart`, {}) // the stand-in fires no hooks
  const madeSecond = await second
  assert.ok(!madeSecond.isError, madeSecond.content[0].text)
  const args = await argv(claudeHelper.id)
  assert.ok(!args.includes('--mcp-config'))
  assert.ok(!args.includes('--allowedTools'))
  const S = P.split('/')[3]
  for (const path of [`/mcp/${claudeHelper.id}`, `/mcp/${claudeHelper.id}/${S}`]) assert.equal((await rpc(path, INITIALIZE)).status, 403, path)

  for (const id of [helper.id, plainHelper.id, claudeHelper.id, 'l-y']) await closeConsole(id)
  await feed.close()
})

test("a lead's helpers skip permissions only when the lead does and the board said so", { timeout: 30000 }, async () => {
  const feed = await events()
  for (const [id, flags, want] of [['l-c', { yolo: true, helpersYolo: true }, true], ['l-n', { helpersYolo: true }, false]]) {
    await openConsole(id, 'claude', { lead: true, ...flags })
    const made = await call(await teamPath(id), 'create_helper', { name: 'Echo', task: 'ping', agent: 'codex' })
    assert.ok(!made.isError, made.content[0].text)
    const helper = feed.seen.find((e) => e.type === 'helper' && e.parent === id)
    assert.equal(helper.yolo, want, id)
    assert.equal((await argv(helper.id)).includes('--dangerously-bypass-approvals-and-sandbox'), want, id)
  }
  await feed.close()
})

test('helpers are offered and accept only agent CLIs', async () => {
  await openConsole('l-h', 'claude', { lead: true })
  const P = await teamPath('l-h')
  const feed = await events()

  const tools = (await (await rpc(P, { id: 2, method: 'tools/list' })).json()).result.tools
  const offered = tools.find((t) => t.name === 'create_helper').inputSchema.properties.agent.enum
  assert.deepEqual(offered, AGENTS.filter((a) => a.cmd).map((a) => a.id))
  assert.ok(!offered.includes('shell'))

  const mark = feed.seen.length
  const running = (await board.sessions()).length
  const refused = await call(P, 'create_helper', { name: 'Sh', task: 'echo hi', agent: 'shell' })
  assert.equal(refused.isError, true)
  assert.match(refused.content[0].text, /unknown agent shell/)
  await sleep(500)
  assert.deepEqual(feed.seen.slice(mark).filter((e) => ['helper', 'spawn'].includes(e.type)), [])
  assert.equal((await board.sessions()).length, running)

  await closeConsole('l-h')
  await feed.close()
})
