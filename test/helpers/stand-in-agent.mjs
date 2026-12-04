// A test-owned stand-in for an agent CLI (the hook-less `gemini` by default): a console the server treats
// as an agent, which records its argv and every byte it receives, shows a question on request, and prints
// a failure line or an OSC 9 notification on request.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import WebSocket from 'ws'
import { startServerFixture } from './server-fixture.mjs'

export const MENU = 'Do you want to proceed?\n❯ 1. Yes\n  2. No\n'
// The pointer starts on a refusal, so answering it needs no arrow keys (the stand-in never moves it).
export const REFUSAL_MENU = 'Do you want to proceed?\n❯ 1. No\n  2. Yes\n'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// Run by the test's own Node, so the console's PATH need not hold one.
const STAND_IN = `#!${process.execPath}
const fs = require('fs')
const path = require('path')
const MENU = ${JSON.stringify(MENU)}
const REFUSAL_MENU = ${JSON.stringify(REFUSAL_MENU)}
const log = path.join(process.env.HOME, 'received-' + process.env.WHEELHOUSE_ID + '.log')
fs.writeFileSync(path.join(process.env.HOME, 'argv-' + process.env.WHEELHOUSE_ID + '.json'), JSON.stringify(process.argv.slice(2)))
const out = (text) => process.stdout.write(text)
let showing = false
let typed = ''
let sticky = false
const menu = (m = MENU) => { out('\\x1b[2J\\x1b[H' + m.replace(/\\n/g, '\\r\\n')); showing = true }
// The menu with four more lines under it, which no longer reads as a question.
const busyMenu = () => out('\\x1b[2J\\x1b[H' + MENU.replace(/\\n/g, '\\r\\n') + 'step 1\\r\\nstep 2\\r\\nstep 3\\r\\nstep 4\\r\\n')
process.stdin.setRawMode(true)
out('STAND_IN_READY\\r\\n')
if (fs.existsSync('ask-at-start')) menu()
process.stdin.on('data', (chunk) => {
  fs.appendFileSync(log, chunk)
  const text = chunk.toString()
  if (!text.includes('\\r')) typed += text
  else { const line = typed; typed = ''; if (line.includes('STAND_IN_REDRAW')) setTimeout(() => out('> ' + line + '\\r\\n'), 100) }
  if (text.includes('STAND_IN_REPLY')) for (const ms of [1000, 2000, 3000]) setTimeout(() => out('BUILD FAILED\\r\\n'), ms)
  if (text.includes('STAND_IN_LATE')) setTimeout(() => out('BUILD FAILED\\r\\n'), 6000)
  // 1 s into the 2 s window after an estimated Done that lands at about 2.5 s.
  if (text.includes('STAND_IN_AFTER_DONE')) setTimeout(() => out('BUILD FAILED\\r\\n'), 3500)
  // Output after a notice without typing after it: 'OSC_DONE STAND_IN_BURST' is one input, the notice then the lines.
  if (text.includes('STAND_IN_BURST')) for (let i = 1; i <= 20; i++) setTimeout(() => out('line ' + i + '\\r\\n'), i * 50)
  // A turn Codex starts by itself 3 s after 'OSC_DONE STAND_IN_NEXT_TURN', with no typing: its lines, then its notice.
  if (text.includes('STAND_IN_NEXT_TURN')) {
    for (let i = 1; i <= 20; i++) setTimeout(() => out('next ' + i + '\\r\\n'), 3000 + i * 50)
    setTimeout(() => out('\\x1b]9;Created next.txt\\x07'), 4500)
  }
  // The same, but its lines start 1 s after the notice, inside Done's 2 s, and run on to 3.5 s.
  if (text.includes('STAND_IN_EARLY_TURN')) {
    for (let i = 1; i <= 25; i++) setTimeout(() => out('early ' + i + '\\r\\n'), 1000 + i * 100)
    setTimeout(() => out('\\x1b]9;Created early.txt\\x07'), 4500)
  }
  // Ctrl-C drops the menu back to the prompt, as Gemini and Codex do.
  if (showing && text === '\\x03') { out('\\x1b[2J\\x1b[Hprompt>\\r\\n'); showing = false }
  else if (showing && text.includes('\\r')) {
    if (!sticky) { out('\\x1b[2J\\x1b[HANSWERED\\r\\n'); showing = false }
  } else if (text.includes('SHOW_STICKY_MENU')) { menu(); sticky = true }
  else if (text.includes('SHOW_REFUSAL_MENU')) menu(REFUSAL_MENU)
  else if (text.includes('SHOW_MENU_THEN_REPAINT')) {
    menu()
    for (let ms = 500; ms <= 2000; ms += 300) setTimeout(busyMenu, ms)
  }
  else if (text.includes('SHOW_MENU')) menu()
  // Codex's OSC 9 notifications. The bytes follow Codex's documented form and its binary's prefixes;
  // they are not yet captured from a live run, which the #72 observation is to confirm.
  else if (text.includes('OSC_APPROVAL')) out('\\x1b]9;Approval requested: touch probe.txt\\x07Waiting for approval\\r\\n')
  else if (text.includes('OSC_DONE')) out('\\x1b]9;Created probe.txt containing hi\\x07')
  else if (text.includes('OSC_SPLIT')) { out('\\x1b]9;Approval req'); setTimeout(() => out('uested: touch probe.txt\\x07'), 60) }
  else if (text.includes('OSC_PROGRESS')) out('\\x1b]9;4;1;50\\x07')
  else if (!text.includes('STAND_IN_BURST')) out(text.replace(/\\r|\\n/g, '\\r\\n'))
})
`

export function installStandIn(home, names = ['gemini']) {
  const bin = path.join(home, 'stand-in', 'bin')
  fs.mkdirSync(bin, { recursive: true })
  for (const name of names) fs.writeFileSync(path.join(bin, name), STAND_IN, { mode: 0o755 })
  // Consoles run `zsh -lic` with ZDOTDIR=home: this puts the stand-in first on their PATH.
  fs.appendFileSync(path.join(home, '.zshrc'), '\nexport PATH="$HOME/stand-in/bin:$PATH"\n')
}

export function received(home, id) {
  try {
    return fs.readFileSync(path.join(home, `received-${id}.log`), 'utf8')
  } catch (e) {
    if (e.code === 'ENOENT') return ''
    throw e
  }
}

// Resolves once a test's first output counts: the stand-in is up, the attach's resize quiet second
// (and its repaint) is over, and no startup output is still holding the console at `working`.
export async function openConsole(fixture, id, { agent = 'gemini', cwd, rows = 24, standIns = ['gemini'] } = {}) {
  const where = cwd ? `&cwd=${encodeURIComponent(cwd)}` : ''
  const ws = new WebSocket(`ws://127.0.0.1:${fixture.port}/ws/pty?id=${id}&agent=${agent}${where}&cols=80&rows=${rows}`, { origin: 'http://localhost:5173' })
  await new Promise((resolve, reject) => {
    ws.on('open', resolve)
    ws.on('error', reject)
  })
  if (!standIns.includes(agent)) return ws
  const opened = Date.now()
  let last = { text: '', status: 'none' }
  while (Date.now() - opened < 15000) {
    const text = (await (await fixture.request('POST', `/api/pty/${id}/tail`, { chars: 4000 })).json()).text ?? ''
    const status = (await (await fixture.request('GET', '/api/sessions')).json()).find((s) => s.id === id)?.status ?? 'none'
    last = { text, status }
    if (text.includes('STAND_IN_READY') && Date.now() - opened >= 1200 && status !== 'working') return ws
    await sleep(150)
  }
  ws.close()
  throw new Error(`stand-in ${id} never became ready; status ${last.status}, tail ${JSON.stringify(last.text.slice(-500))}\n${fixture.diagnostics()}`)
}

export async function startBoard({ standIns = ['gemini'] } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vibeboard-test-'))
  installStandIn(home, standIns)
  const shell = fs.existsSync('/bin/zsh') ? '/bin/zsh' : process.env.SHELL
  const fixture = await startServerFixture({ root: ROOT, home, shell })
  const api = (method, url, body, headers = {}) => fixture.request(method, url, body, headers)
  const board = {
    home,
    fixture,
    api,
    tail: async (id, chars = 4000) => (await (await api('POST', `/api/pty/${id}/tail`, { chars })).json()).text,
    until: async (fn, ms = 8000) => {
      const t0 = Date.now()
      while (Date.now() - t0 < ms) {
        if (await fn()) return true
        await sleep(150)
      }
      return false
    },
    received: (id) => received(home, id),
    open: (id, opts = {}) => openConsole(fixture, id, { cwd: home, standIns, ...opts }),
    sessions: async () => (await api('GET', '/api/sessions')).json(),
    // The server and its consoles write to HOME until they are gone: removing it earlier races them.
    stop: async () => {
      await fixture.stop()
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    },
  }
  return board
}
