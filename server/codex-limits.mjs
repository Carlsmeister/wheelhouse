// Codex plan limits as `codex app-server` reports them over stdio (JSON-RPC, one message per line):
// account/read, then account/rateLimits/read for a ChatGPT sign-in. Codex fetches its own limits.
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import readline from 'node:readline'

const LABELS = { apiKey: 'an API key', amazonBedrock: 'Amazon Bedrock', gcp: 'Google Cloud' }

export function windowTitle(mins) {
  if (mins == null) return 'Limit'
  if (mins === 10080) return 'Weekly limit'
  return mins % 60 === 0 ? `${mins / 60}h limit` : `${mins}m limit`
}

// resetsAt is Unix seconds.
export function resetText(resetsAt) {
  if (resetsAt == null) return null
  return new Date(resetsAt * 1000).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
}

export function codexLimits(account, rateLimits) {
  const none = (detail, reason = 'no-plan') => ({ plan: null, limits: [], unavailable: { reason, detail } })
  if (!account.account) {
    if (account.requiresOpenaiAuth === false)
      return none('Codex uses a provider that needs no OpenAI sign-in, so it has no ChatGPT plan limits.')
    return none("Codex isn't signed in on this account. Sign in in a Codex console, then refresh.", 'signed-out')
  }
  const { type } = account.account
  if (type !== 'chatgpt') return none(`Codex is signed in with ${LABELS[type] ?? `a ${type} sign-in`}, which has no ChatGPT plan limits.`)
  const view = rateLimits?.rateLimits ?? {}
  const windows = (b, name) =>
    [b.primary, b.secondary]
      .filter(Boolean)
      .map((w) => ({ title: name ? `${name} · ${windowTitle(w.windowDurationMins)}` : windowTitle(w.windowDurationMins), pct: w.usedPercent, resets: resetText(w.resetsAt) }))
  const shown = view.limitId ?? 'codex'
  const limits = [
    ...windows(view),
    ...Object.entries(rateLimits?.rateLimitsByLimitId ?? {})
      .filter(([key]) => key !== shown)
      .flatMap(([key, b]) => windows(b, b.limitName ?? key)),
  ]
  const plan = view.planType ?? account.account.planType ?? null
  if (!limits.length) return { ...none('Codex reports no plan limit windows for this ChatGPT account.'), plan }
  return { plan, limits, unavailable: null }
}

export function readCodexLimits({ shell, env, timeoutMs = 15_000 }) {
  // Codex refuses a CODEX_HOME that does not exist; a profile's first read finds none.
  if (env.CODEX_HOME) fs.mkdirSync(env.CODEX_HOME, { recursive: true })
  return new Promise((resolve, reject) => {
    const child = spawn(shell, ['-lic', 'exec codex app-server'], { env, stdio: ['pipe', 'pipe', 'pipe'], detached: true })
    const pending = new Map() // id -> method
    let done = false
    let account
    const send = (msg) => {
      if (msg.id !== undefined) pending.set(msg.id, msg.method)
      child.stdin.write(JSON.stringify(msg) + '\n')
    }
    const finish = (err, data) => {
      if (done) return
      done = true
      clearTimeout(timer)
      child.stdin.end()
      // When `codex` is a shell function, `exec` leaves an interactive zsh that ignores SIGTERM.
      for (const sig of ['SIGTERM', 'SIGKILL'])
        setTimeout(() => {
          try {
            process.kill(-child.pid, sig)
          } catch {}
          try {
            child.kill(sig)
          } catch {}
        }, sig === 'SIGTERM' ? 0 : 2000).unref()
      err ? reject(err) : resolve(data)
    }
    const timer = setTimeout(() => finish(new Error(`codex app-server did not answer within ${timeoutMs / 1000} s`)), timeoutMs)
    child.on('error', (e) => finish(e))
    child.on('exit', (code) => finish(new Error(`codex app-server exited (code ${code})`)))
    child.stdin.on('error', () => {}) // a child gone before our write: its exit reports it
    child.stderr.resume()
    readline.createInterface({ input: child.stdout }).on('line', (line) => {
      let msg
      try {
        msg = JSON.parse(line)
      } catch {
        return // shell start-up output
      }
      // The app-server's own requests and notifications carry a method, and their ids can repeat ours.
      if (!msg || msg.method !== undefined || !pending.has(msg.id)) return
      const method = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.error) return finish(new Error(`codex app-server: ${method}: ${msg.error.message}`))
      // A malformed answer must fail this read, never escape the listener and take the server down.
      try {
        if (method === 'account/read') {
          account = msg.result
          if (account?.account?.type === 'chatgpt') send({ id: 3, method: 'account/rateLimits/read' })
          else finish(null, codexLimits(account, null))
        } else if (method === 'account/rateLimits/read') finish(null, codexLimits(account, msg.result))
      } catch (e) {
        finish(new Error(`codex app-server: ${method}: unexpected answer (${e.message})`))
      }
    })
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'wheelhouse', version: '1.0.0' } } })
    send({ method: 'initialized' })
    send({ id: 2, method: 'account/read', params: { refreshToken: false } })
  })
}
