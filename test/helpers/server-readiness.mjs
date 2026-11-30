import { randomBytes } from 'node:crypto'
import { performance } from 'node:perf_hooks'

const CADENCE_MS = 150
export const plain = (text) => text.replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, '')
const pause = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)))
const remaining = (deadline) => Math.max(0, deadline - performance.now())

// A hung callback must not outlive the readiness deadline. The deadline, not the callback, is what
// ran out: a healthy request can still be in flight when it does.
async function within(deadline, label, fn) {
  let timer
  try {
    return await Promise.race([Promise.resolve().then(fn), new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`readiness timed out while waiting for ${label}`)), remaining(deadline))
    })])
  } finally { clearTimeout(timer) }
}

// Proves the shell executes input: initial idle, session presence or an open WebSocket do not.
export async function waitForShell({ ws, id, tail, assertAlive, diagnostics, timeoutMs = 15000 }) {
  const deadline = performance.now() + timeoutMs
  const token = randomBytes(6).toString('hex')
  const marker = `WH_READY_${token}`
  // printf joins the fragments, so only executed output holds the marker, never the echoed command.
  // The leading newline keeps a prompt or echo from prefixing the marker line.
  const probe = JSON.stringify({ t: 'i', d: `printf '\\n%s_%s\\n' WH_READY ${token}\r` })
  let last = ''
  const fail = (message) => new Error(`shell ${id} ${message}\nlast tail: ${JSON.stringify(plain(String(last)).slice(-500))}\n${diagnostics()}`)
  for (;;) {
    assertAlive() // its error already carries the fixture diagnostics
    if (!remaining(deadline)) throw fail('readiness timed out')
    try {
      await within(deadline, 'probe send', () => new Promise((resolve, reject) => ws.send(probe, (e) => (e ? reject(e) : resolve()))))
      await pause(Math.min(CADENCE_MS, remaining(deadline)))
      last = await within(deadline, 'tail', () => tail(id))
    } catch (e) { throw fail(e.message) }
    if (plain(String(last)).split(/[\r\n]+/).includes(marker)) return
  }
}

// Proves the server's own screen shows the question. Index 9 is no option on the two-option test
// menu: 400 means the question is seen and nothing was chosen; 409 means not seen yet.
export async function waitForMenu({ answer, askId, diagnostics, assertAlive, timeoutMs = 15000 }) {
  const deadline = performance.now() + timeoutMs
  let last = 'none'
  const fail = (message) => new Error(`menu ${askId} ${message}; last status ${last}\n${diagnostics()}`)
  for (;;) {
    assertAlive()
    if (!remaining(deadline)) throw fail('readiness timed out')
    try { last = (await within(deadline, 'answer', () => answer(askId, 9))).status }
    catch (e) { throw fail(e.message) }
    if (last === 400) return
    if (last !== 409) throw fail('got an unexpected response')
    await pause(Math.min(CADENCE_MS, remaining(deadline)))
  }
}
