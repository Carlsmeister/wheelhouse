// The plan-limits read for Codex, through the route, against a stand-in `codex app-server` on the login shell's PATH.
// The fixtures copy the keys and nesting of a real `codex app-server` exchange (codex-cli 0.172.0, 2026-12-01:
// account/read and account/rateLimits/read, signed in with ChatGPT and with an empty CODEX_HOME), with synthetic values.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { startServerFixture } from './helpers/server-fixture.mjs'
import { readCodexLimits, codexLimits, windowTitle, resetText } from '../server/codex-limits.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const fx = (name) => JSON.parse(fs.readFileSync(new URL(`./fixtures/codex-app-server/${name}.json`, import.meta.url)))
const RESET = /^[A-Z][a-z]{2} \d{1,2}, \d{1,2}:\d{2} (AM|PM)$/

// Run by the test's own Node. Its answers and log live in the CODEX_HOME it was started with.
const STAND_IN = `#!${process.execPath}
const fs = require('fs')
const path = require('path')
const readline = require('readline')
if (process.argv[2] !== 'app-server') process.exit(2)
// As the real Codex, refuse a CODEX_HOME that does not exist.
if (process.env.CODEX_HOME && !fs.existsSync(process.env.CODEX_HOME)) process.exit(1)
const dir = process.env.CODEX_HOME || path.join(process.env.HOME, '.codex')
let mode
try { mode = JSON.parse(fs.readFileSync(path.join(dir, 'stand-in-codex.json'), 'utf8')) } catch { mode = { account: { account: null, requiresOpenaiAuth: true } } }
fs.mkdirSync(dir, { recursive: true })
fs.appendFileSync(path.join(dir, 'starts.log'), 'start\\n')
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n')
if (mode.banner) process.stdout.write(mode.banner + '\\n')
const rl = readline.createInterface({ input: process.stdin })
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.id === undefined || mode.silent) return
  if (msg.method === 'initialize') return send({ id: msg.id, result: { userAgent: 'stand-in' } })
  if (msg.method === 'account/read') {
    // The real app-server sends messages of its own before its answers.
    send({ method: 'configWarning', params: {} })
    send({ id: 2, method: 'stand-in/ask', params: {} })
    return send({ id: msg.id, result: mode.account })
  }
  if (msg.method === 'account/rateLimits/read')
    return send(mode.rateLimits?.error ? { id: msg.id, error: mode.rateLimits.error } : { id: msg.id, result: mode.rateLimits })
})
rl.on('close', () => process.exit(0))
`

let fixture, home, bin, codexDir, profilesDir

const setup = (dir, mode) => {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'stand-in-codex.json'), JSON.stringify(mode))
  fs.writeFileSync(path.join(dir, 'starts.log'), '')
}
const limits = (q) => fixture.request('GET', `/api/usage/limits?${q}`)

before(async () => {
  // The runner's own profile must never reach the stand-ins.
  delete process.env.CLAUDE_CONFIG_DIR
  delete process.env.CODEX_HOME
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'wheelhouse-codex-limits-'))
  codexDir = path.join(home, '.codex')
  profilesDir = path.join(home, '.wheelhouse', 'profiles')
  bin = path.join(home, 'stand-in', 'bin')
  fs.mkdirSync(bin, { recursive: true })
  fs.writeFileSync(path.join(bin, 'codex'), STAND_IN, { mode: 0o755 })
  // The reader runs `zsh -lic` with ZDOTDIR=home: this puts the stand-in first on its PATH.
  fs.appendFileSync(path.join(home, '.zshrc'), '\nexport PATH="$HOME/stand-in/bin:$PATH"\n')
  fixture = await startServerFixture({ root: ROOT, home, shell: '/bin/zsh' })
})

after(async () => {
  await fixture?.stop()
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

test('signed in with ChatGPT: the 5h and weekly limits with reset times and the plan', async () => {
  setup(codexDir, { account: fx('account-chatgpt'), rateLimits: fx('rate-limits') })
  const r = await limits('agent=codex&fresh=1')
  assert.equal(r.status, 200)
  const body = await r.json()
  assert.equal(body.plan, 'plus')
  assert.deepEqual(body.limits.map((l) => [l.title, l.pct]), [['5h limit', 37], ['Weekly limit', 24]])
  assert.ok(body.limits.every((l) => RESET.test(l.resets)))
  assert.deepEqual(body.insights, [])
  assert.equal(body.unavailable, null)
})

test('signed out, with rollouts that carry rate limits: no limit is taken from the logs', async () => {
  setup(codexDir, { account: fx('account-signed-out') })
  const day = path.join(codexDir, 'sessions', '2026', '12', '01')
  fs.mkdirSync(day, { recursive: true })
  const event = { timestamp: '2026-12-01T10:00:00Z', type: 'event_msg', payload: { type: 'token_count', info: null, rate_limits: { primary: { used_percent: 50, window_minutes: 300, resets_at: 1767225600 } } } }
  fs.writeFileSync(path.join(day, 'rollout.jsonl'), JSON.stringify(event) + '\n')
  const r = await limits('agent=codex&fresh=1')
  assert.equal(r.status, 200)
  const body = await r.json()
  assert.deepEqual(body.limits, [])
  assert.equal(body.unavailable.reason, 'signed-out')
  assert.ok(body.unavailable.detail.length > 0)
})

test('an API-key sign-in: reason no-plan, naming the API key', async () => {
  setup(codexDir, { account: fx('account-api-key') })
  const body = await (await limits('agent=codex&fresh=1')).json()
  assert.deepEqual(body.limits, [])
  assert.equal(body.unavailable.reason, 'no-plan')
  assert.match(body.unavailable.detail, /API key/)
})

test('a profile reads its own CODEX_HOME, made if missing', async () => {
  setup(codexDir, { account: fx('account-signed-out') })
  setup(path.join(profilesDir, 'p1'), { account: fx('account-chatgpt'), rateLimits: fx('rate-limits') })
  assert.equal((await (await limits('agent=codex&profile=p1&fresh=1')).json()).limits.length, 2)
  const r = await limits('agent=codex&profile=p2&fresh=1')
  assert.equal(r.status, 200)
  assert.equal((await r.json()).unavailable.reason, 'signed-out')
  assert.ok(fs.existsSync(path.join(profilesDir, 'p2')))
})

test('shell start-up output before the JSON is skipped', async () => {
  setup(codexDir, { banner: 'Welcome to zsh', account: fx('account-chatgpt'), rateLimits: fx('rate-limits') })
  assert.equal((await (await limits('agent=codex&fresh=1')).json()).limits.length, 2)
})

test('an app-server without the method fails at once, naming it', async () => {
  setup(codexDir, { account: fx('account-chatgpt'), rateLimits: { error: { code: -32601, message: 'method not found' } } })
  const r = await limits('agent=codex&fresh=1')
  assert.equal(r.status, 502)
  const { error } = await r.json()
  assert.match(error, /account\/rateLimits\/read/)
  assert.match(error, /method not found/)
})

test('a malformed answer fails the read, and the server keeps answering', async () => {
  setup(codexDir, { account: fx('account-chatgpt'), rateLimits: { ...fx('rate-limits'), rateLimitsByLimitId: { spark: null } } })
  assert.equal((await limits('agent=codex&fresh=1')).status, 502)
  setup(codexDir, { account: null })
  assert.equal((await limits('agent=codex&fresh=1')).status, 502)
  setup(codexDir, { account: fx('account-chatgpt'), rateLimits: fx('rate-limits') })
  assert.equal((await (await limits('agent=codex&fresh=1')).json()).limits.length, 2)
})

test('two reads at once share one app-server', async () => {
  setup(codexDir, { account: fx('account-chatgpt'), rateLimits: fx('rate-limits') })
  const [a, b] = await Promise.all([limits('agent=codex&fresh=1'), limits('agent=codex&fresh=1')])
  assert.equal(a.status, 200)
  assert.equal(b.status, 200)
  assert.deepEqual((await a.json()).limits, (await b.json()).limits)
  assert.equal(fs.readFileSync(path.join(codexDir, 'starts.log'), 'utf8').split('\n').filter(Boolean).length, 1)
})

test('an app-server that never answers times out', { timeout: 5000 }, async () => {
  const dir = path.join(home, 'silent')
  setup(dir, { silent: true, account: fx('account-chatgpt') })
  const env = { PATH: `${bin}:${process.env.PATH}`, HOME: home, ZDOTDIR: home, CODEX_HOME: dir }
  await assert.rejects(readCodexLimits({ shell: '/bin/zsh', env, timeoutMs: 500 }), /did not answer/)
})

test('codexLimits keeps one window when the other is missing', () => {
  const r = codexLimits(fx('account-chatgpt'), { rateLimits: { ...fx('rate-limits').rateLimits, secondary: null } })
  assert.deepEqual(r.limits.map((l) => l.title), ['5h limit'])
})

test('codexLimits adds the other metered buckets, named, and the shown one once', () => {
  const rl = fx('rate-limits')
  const main = { ...rl.rateLimits, limitId: 'main' }
  const spark = { ...rl.rateLimits, limitId: 'spark', limitName: 'Spark', secondary: null }
  const extra = { ...rl.rateLimits, limitId: 'extra', limitName: null, secondary: null }
  const r = codexLimits(fx('account-chatgpt'), { ...rl, rateLimits: main, rateLimitsByLimitId: { main, spark, extra } })
  assert.deepEqual(r.limits.map((l) => l.title), ['5h limit', 'Weekly limit', 'Spark · 5h limit', 'extra · 5h limit'])
  const noId = codexLimits(fx('account-chatgpt'), { ...rl, rateLimits: { ...main, limitId: null }, rateLimitsByLimitId: { codex: main } })
  assert.deepEqual(noId.limits.map((l) => l.title), ['5h limit', 'Weekly limit'])
})

test('codexLimits with no windows: reason no-plan', () => {
  const rl = fx('rate-limits')
  const empty = { ...rl.rateLimits, primary: null, secondary: null }
  const r = codexLimits(fx('account-chatgpt'), { ...rl, rateLimits: empty, rateLimitsByLimitId: { codex: empty } })
  assert.deepEqual(r.limits, [])
  assert.equal(r.unavailable.reason, 'no-plan')
})

test('codexLimits with a provider that needs no OpenAI sign-in: no-plan, not signed-out', () => {
  const r = codexLimits({ account: null, requiresOpenaiAuth: false }, null)
  assert.deepEqual(r.limits, [])
  assert.equal(r.unavailable.reason, 'no-plan')
  assert.match(r.unavailable.detail, /needs no OpenAI sign-in/)
})

test('windowTitle and resetText', () => {
  assert.equal(windowTitle(300), '5h limit')
  assert.equal(windowTitle(10080), 'Weekly limit')
  assert.equal(windowTitle(1440), '24h limit')
  assert.equal(windowTitle(45), '45m limit')
  assert.equal(windowTitle(null), 'Limit')
  assert.equal(resetText(null), null)
  assert.match(resetText(1767225600), RESET)
  assert.match(resetText(1767225600), /^(Dec 31|Jan 1), /) // 2026-01-01T00:00Z in any time zone; milliseconds would read as Jan 21, 1970
})
