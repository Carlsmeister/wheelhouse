import { spawn } from 'node:child_process'
import http from 'node:http'
import path from 'node:path'
import { performance } from 'node:perf_hooks'

const CAPTURE_LIMIT = 64 * 1024
const remaining = (deadline) => Math.max(0, deadline - performance.now())
const pause = (ms) => new Promise((r) => setTimeout(r, ms))
const bounded = async (promise, ms, label) => {
  let timer
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out`)), Math.max(1, ms))
    })])
  } finally { clearTimeout(timer) }
}

async function reserveLoopbackPort() {
  const server = http.createServer()
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const port = server.address().port
  await new Promise((resolve, reject) => server.close((e) => e ? reject(e) : resolve()))
  return port
}

// http.request preserves headers (including Sec-Fetch-Site) that fetch may rewrite.
// Buffer the body under the same deadline as the headers, before returning Response.
function requestBody(base, method, url, body, headers, ms) {
  return new Promise((resolve, reject) => {
    let response
    const payload = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body)
    const request = http.request(base + url, { method, headers: { 'content-type': 'application/json', ...headers } })
    const timer = setTimeout(() => request.destroy(new Error('HTTP request/body deadline timed out')), Math.max(1, ms))
    const finish = (error, value) => {
      clearTimeout(timer)
      if (error) { response?.destroy(); reject(error) }
      else resolve(value)
    }
    request.once('error', (e) => finish(e))
    request.once('response', (res) => {
      response = res
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.once('error', (e) => finish(e))
      res.once('end', () => {
        try {
          const empty = method === 'HEAD' || [204, 205, 304].includes(res.statusCode)
          finish(null, new Response(empty ? null : Buffer.concat(chunks), { status: res.statusCode, headers: res.headers }))
        } catch (e) { finish(e) }
      })
    })
    request.end(payload)
  })
}

export async function startServerFixture({ root, home, shell = process.env.SHELL || '/bin/sh',
  startupMs = 30000, stopMs = 5000, killMs = 2000, maxAttempts = 3,
  command = process.execPath, args = [path.join(root, 'server/index.mjs')], reservePort = reserveLoopbackPort }) {
  const deadline = performance.now() + startupMs
  const attempts = []
  const diagnostics = () => attempts.map((a) => `${a.metadata()}\nstdout${a.out.truncated ? ' [truncated]' : ''}:\n${a.out.bytes.toString()}\nstderr${a.err.truncated ? ' [truncated]' : ''}:\n${a.err.bytes.toString()}`).join('\n')
  const fail = (message) => new Error(`${message}\n${diagnostics()}`)

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (!remaining(deadline)) throw fail('startup deadline timed out')
    const port = await bounded(Promise.resolve().then(reservePort), remaining(deadline), 'port reservation')
    if (!Number.isInteger(port) || port <= 0 || port > 65535) throw fail('invalid reserved port')
    if (!remaining(deadline)) throw fail('startup deadline timed out before spawn')
    const base = `http://127.0.0.1:${port}`
    const env = { ...process.env, HOME: home, WHEELHOUSE_DATA: path.join(home, '.wheelhouse'), ZDOTDIR: home,
      SHELL: shell, PORT: String(port), CLAUDECODE: '1', CLAUDE_CODE_CHILD_SESSION: '1', WHEELHOUSE_NO_LLM: '1' }
    delete env.NODE_ENV
    const child = spawn(command, args, { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] })
    const a = { child, out: { bytes: Buffer.alloc(0), truncated: false }, err: { bytes: Buffer.alloc(0), truncated: false },
      exited: false, closed: false, code: null, signal: null, spawnError: null, announced: false, ready: false, collision: false, parserError: null }
    a.metadata = () => `pid=${child.pid ?? 'unassigned'} endpoint=${base} home=${home} data=${path.join(home, '.wheelhouse')} attempt=${attempt} exit=${a.spawnError ? `spawn:${a.spawnError.code}` : a.exited ? a.code : 'running'} signal=${a.signal ?? 'none'} close=${a.closed}`
    let exitResolve, closeResolve
    const exited = new Promise((r) => { exitResolve = r })
    const closed = new Promise((r) => { closeResolve = r })
    child.once('error', (e) => { a.spawnError = e; a.exited = true; exitResolve() })
    child.once('exit', (code, signal) => { a.exited = true; a.code = code; a.signal = signal; exitResolve() })
    child.once('close', () => { a.closed = true; closeResolve() })
    attempts.push(a)
    console.log(`[server-fixture] start ${a.metadata()}`)

    const capture = (stream, chunk) => {
      stream.truncated ||= stream.bytes.length + chunk.length > CAPTURE_LIMIT
      stream.bytes = Buffer.concat([stream.bytes, chunk]).subarray(0, CAPTURE_LIMIT)
    }
    // Parse original complete lines, never the truncated diagnostic representation.
    const lineParser = (onLine) => {
      let pending = Buffer.alloc(0)
      return (chunk) => {
        let offset = 0
        while (offset < chunk.length) {
          const newline = chunk.indexOf(10, offset)
          const end = newline === -1 ? chunk.length : newline
          if (pending.length + end - offset > CAPTURE_LIMIT) { a.parserError = new Error('startup output line limit overflow'); return }
          pending = Buffer.concat([pending, chunk.subarray(offset, end)])
          if (newline === -1) return
          onLine(pending.toString().replace(/\r$/, ''))
          pending = Buffer.alloc(0)
          offset = newline + 1
        }
      }
    }
    const stdoutLine = lineParser((line) => { if (line === `Wheelhouse server on ${base}`) a.announced = true })
    const stderrLine = lineParser((line) => { if (line === `port ${port} is in use by another program`) a.collision = true })
    child.stdout.on('data', (chunk) => { capture(a.out, chunk); if (!a.announced) stdoutLine(chunk) })
    // Collision lines matter only during startup; a long line once ready must not fail later requests.
    child.stderr.on('data', (chunk) => { capture(a.err, chunk); if (!a.ready) stderrLine(chunk) })

    const assertAlive = () => {
      if (a.spawnError) throw fail(`spawn error: ${a.spawnError.message}`)
      if (a.exited) throw fail('owned child exited')
      if (a.parserError) throw fail(a.parserError.message)
    }
    let stopping
    const stop = () => stopping ??= (async () => {
      let forced = false
      try {
        if (!a.exited) {
          child.kill('SIGTERM')
          try { await bounded(exited, stopMs, 'SIGTERM exit') }
          catch {
            forced = true
            if (!a.exited) child.kill('SIGKILL')
            await bounded(exited, killMs, 'SIGKILL exit')
          }
        }
        if (!a.closed) await bounded(closed, killMs, 'child output close')
        if (forced) throw new Error('forced SIGKILL cleanup; descendant exit not confirmed')
      } catch (e) {
        // Release our pipes even if a descendant kept them open; this does not
        // establish that descendant's exit or permit removal of its HOME.
        child.stdout.destroy(); child.stderr.destroy()
        throw fail(`cleanup failed; HOME retained: ${e.message}`)
      } finally { console.log(`[server-fixture] final ${a.metadata()} forced=${forced}`) }
    })()
    // Ordinary requests get load margin. Only startup health probes are capped at 1 s, below.
    const request = async (method, url, body, headers = {}, ms = 10000) => {
      assertAlive()
      try {
        const response = await requestBody(base, method, url, body, headers, Math.min(30000, ms))
        assertAlive()
        return response
      } catch (e) { throw fail(`HTTP ${method} ${url}: ${e.message}`) }
    }

    try {
      while (!a.announced) {
        assertAlive()
        if (!remaining(deadline)) throw fail('owned announcement deadline timed out')
        await pause(Math.min(20, remaining(deadline)))
      }
      while (remaining(deadline)) {
        assertAlive()
        try {
          const response = await request('GET', '/api/sessions', undefined, {}, Math.min(1000, remaining(deadline)))
          if (response.ok) { assertAlive(); a.ready = true; return { port, base, home, pid: child.pid, request, assertAlive, diagnostics, stop } }
        } catch { assertAlive() }
        await pause(Math.min(30, remaining(deadline)))
      }
      throw fail('HTTP health startup deadline timed out')
    } catch (e) {
      // A failed attempt still owns its child. Retry only after its confirmed
      // exit and complete capture of the server's exact address-in-use line.
      // Both errors came from fail(); keep each first line so a failed cleanup
      // is appended to the startup cause instead of replacing it.
      const cause = e.message.split('\n', 1)[0]
      const cleanup = await stop().then(() => '', (c) => `; ${c.message.split('\n', 1)[0]}`)
      // The loop's own bound ends retries; the next attempt rechecks the deadline.
      if (a.collision && a.exited && a.code === 1 && !a.signal && !cleanup) continue
      throw fail(`startup failed: ${cause}${cleanup}`)
    }
  }
  throw fail('startup collision attempts exhausted')
}
