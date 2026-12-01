// The plan-limits read for Claude, through the route, against a stand-in `claude` on the login shell's PATH:
// trust and sign-in states come back as data, and the probe never types over a question.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { MENU } from './helpers/stand-in-agent.mjs'
import { startServerFixture } from './helpers/server-fixture.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const TRUST = ` Accessing workspace:

 /Users/you/project

 Quick safety check: Is this a project you created or one you trust?
 If not, take a moment to review what's in this folder first.

 Claude Code'll be able to read, edit, and execute files here.

 Security guide

 ❯ No, exit
   Yes, I trust this folder

 Enter to confirm · Esc to cancel
`
const USAGE = [
  '  Current session',
  '  ██████████████████▌                                37% used',
  '  Resets 1:49am (Europe/Rome)',
  '',
  '  Current week (all models)',
  '  ████████████                                       24% used',
  '  Resets Oct 31 at 4:59pm (Europe/Rome)',
  '',
  '  Last 24h · shares overlap',
  '',
  '  82%  Start fresh when you switch tasks · run /clear',
  '  28%  Run fewer sessions at once · up to 10 at once',
  '',
  '  MCP servers             % of usage',
  '  claude-in-chrome               10%',
  '',
].join('\n')

// Run by the test's own Node. Its mode and log live in the config folder it was started with.
const STAND_IN = `#!${process.execPath}
const fs = require('fs')
const path = require('path')
const dir = process.env.CLAUDE_CONFIG_DIR || path.join(process.env.HOME, '.claude')
let mode
try { mode = fs.readFileSync(path.join(dir, 'stand-in-claude.txt'), 'utf8').trim() } catch { process.exit(1) }
const screens = ${JSON.stringify({ trust: TRUST, 'signed-out': 'Choose the text style that looks best with your terminal\n', question: MENU, usage: 'Stand-in Claude\n❯ \n' })}
const out = (text) => process.stdout.write(text.replace(/\\n/g, '\\r\\n'))
process.stdin.setRawMode(true)
out(screens[mode])
let got = ''
let drawn = false
process.stdin.on('data', (chunk) => {
  fs.appendFileSync(path.join(dir, 'received.log'), chunk)
  got += chunk.toString()
  const at = got.indexOf('/usage')
  if (mode === 'usage' && !drawn && at >= 0 && got.indexOf('\\r', at) > at) {
    drawn = true
    out('\\x1b[2J\\x1b[H' + ${JSON.stringify(USAGE)})
  }
})
`

let fixture, home, defaultDir, profilesDir

const mode = (dir, m) => {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'stand-in-claude.txt'), m)
  fs.writeFileSync(path.join(dir, 'received.log'), '')
}
const received = (dir) => {
  try {
    return fs.readFileSync(path.join(dir, 'received.log'), 'utf8')
  } catch (e) {
    if (e.code === 'ENOENT') return ''
    throw e
  }
}
const limits = (q) => fixture.request('GET', `/api/usage/limits?${q}`)

before(async () => {
  // The runner's own profile must never reach the stand-ins.
  delete process.env.CLAUDE_CONFIG_DIR
  delete process.env.CODEX_HOME
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'wheelhouse-limits-'))
  defaultDir = path.join(home, '.claude')
  profilesDir = path.join(home, '.wheelhouse', 'profiles')
  const bin = path.join(home, 'stand-in', 'bin')
  fs.mkdirSync(bin, { recursive: true })
  fs.writeFileSync(path.join(bin, 'claude'), STAND_IN, { mode: 0o755 })
  // The probe runs `zsh -lic` with ZDOTDIR=home: this puts the stand-in first on its PATH.
  fs.appendFileSync(path.join(home, '.zshrc'), '\nexport PATH="$HOME/stand-in/bin:$PATH"\n')
  fixture = await startServerFixture({ root: ROOT, home, shell: '/bin/zsh' })
})

after(async () => {
  await fixture?.stop()
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

test('trust missing: 200 with reason trust and the probe folder, and nothing typed into the dialog', async () => {
  mode(defaultDir, 'trust')
  const r = await limits('agent=claude&fresh=1')
  assert.equal(r.status, 200)
  const body = await r.json()
  assert.deepEqual(body.limits, [])
  assert.equal(body.unavailable.reason, 'trust')
  assert.equal(body.unavailable.folder, path.join(home, '.wheelhouse', 'usage-probe'))
  assert.ok(body.unavailable.detail.length > 0)
  await sleep(500)
  assert.equal(received(defaultDir), '', 'the probe typed into the trust dialog')
  // Claude keeps the default account's trust state in one of these.
  assert.equal(fs.existsSync(path.join(home, '.claude.json')), false, 'trust state written in HOME')
  assert.equal(fs.existsSync(path.join(defaultDir, '.claude.json')), false, 'trust state written in the config folder')
})

test('signed out: 200 with reason signed-out and the probe folder for the setup console', async () => {
  mode(defaultDir, 'signed-out')
  const r = await limits('agent=claude&fresh=1')
  assert.equal(r.status, 200)
  const body = await r.json()
  assert.deepEqual(body.limits, [])
  assert.equal(body.unavailable.reason, 'signed-out')
  assert.equal(body.unavailable.folder, path.join(home, '.wheelhouse', 'usage-probe'))
})

test('another question on screen: 502 naming it, and nothing typed', async () => {
  mode(defaultDir, 'question')
  const r = await limits('agent=claude&fresh=1')
  assert.equal(r.status, 502)
  assert.match((await r.json()).error, /Do you want to proceed\?/)
  await sleep(500)
  assert.equal(received(defaultDir), '', 'the probe typed into the question')
})

test('signed in and trusted: the /usage limits with reset times', async () => {
  mode(defaultDir, 'usage')
  const r = await limits('agent=claude&fresh=1')
  assert.equal(r.status, 200)
  const body = await r.json()
  assert.equal(body.unavailable, null)
  assert.equal(body.plan, null)
  assert.deepEqual(body.limits, [
    { title: 'Current session', pct: 37, resets: '1:49am (Europe/Rome)' },
    { title: 'Current week (all models)', pct: 24, resets: 'Oct 31 at 4:59pm (Europe/Rome)' },
  ])
  assert.equal(body.insights.length, 2)
})

test('a finished setup shows on the next read: unavailable results are not cached', async () => {
  const dir = path.join(profilesDir, 'cache1')
  mode(dir, 'trust')
  assert.equal((await (await limits('agent=claude&profile=cache1')).json()).unavailable.reason, 'trust')
  mode(dir, 'usage')
  assert.equal((await (await limits('agent=claude&profile=cache1')).json()).limits.length, 2)
})

test('figures cached before do not answer once the account has lost them', async () => {
  const dir = path.join(profilesDir, 'cache2')
  mode(dir, 'usage')
  assert.equal((await (await limits('agent=claude&profile=cache2')).json()).limits.length, 2)
  mode(dir, 'trust')
  assert.equal((await (await limits('agent=claude&profile=cache2&fresh=1')).json()).unavailable.reason, 'trust')
  const again = await (await limits('agent=claude&profile=cache2')).json()
  assert.equal(again.unavailable?.reason, 'trust')
  assert.deepEqual(again.limits, [])
})

test('a profile reads its own config folder', async () => {
  mode(defaultDir, 'usage')
  mode(path.join(profilesDir, 'p1'), 'trust')
  assert.equal((await (await limits('agent=claude&fresh=1')).json()).limits.length, 2)
  assert.equal((await (await limits('agent=claude&profile=p1&fresh=1')).json()).unavailable.reason, 'trust')
})

test('a profile value that is no profile id, or an agent with no limits source, is refused', async () => {
  assert.equal((await limits('agent=claude&profile=..%2Fx')).status, 400)
  assert.equal((await limits('agent=gemini')).status, 400)
})
