import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { writeDurable } from '../server/durable.mjs'

// Every test gets its own throwaway folder; the real home is never touched.
const scratch = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wheelhouse-durable-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return path.join(dir, 'state.json')
}

test('the new content is on disk before it replaces the file', (t) => {
  const file = scratch(t)
  fs.writeFileSync(file, '{"old":1}')
  fs.writeFileSync(file + '.tmp', '{"half":') // left by an earlier crash
  const calls = []
  const { fsyncSync, renameSync } = fs
  t.mock.method(fs, 'fsyncSync', (fd) => (calls.push('fsync'), fsyncSync(fd)))
  t.mock.method(fs, 'renameSync', (from, to) => (calls.push('rename'), renameSync(from, to)))
  writeDurable(file, '{"new":1}')
  assert.deepEqual(calls, ['fsync', 'rename'])
  assert.equal(fs.readFileSync(file, 'utf8'), '{"new":1}')
  assert.equal(fs.existsSync(file + '.tmp'), false)
})

test('a write that cannot reach the disk leaves the old file and closes its descriptor', (t) => {
  const file = scratch(t)
  fs.writeFileSync(file, '{"old":1}')
  t.mock.method(fs, 'fsyncSync', () => {
    throw new Error('disk gone')
  })
  const close = t.mock.method(fs, 'closeSync')
  assert.throws(() => writeDurable(file, '{"new":1}'), /disk gone/)
  assert.equal(close.mock.callCount(), 1)
  t.mock.restoreAll()
  assert.equal(fs.readFileSync(file, 'utf8'), '{"old":1}')
})

const loopFixture = async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wheelhouse-loops-durable-'))
  const file = path.join(dir, 'loops.json')
  t.after(() => {
    t.mock.restoreAll()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  fs.writeFileSync(file, '[]')
  const previousData = process.env.WHEELHOUSE_DATA
  let createLoops
  try {
    process.env.WHEELHOUSE_DATA = dir
    ;({ createLoops } = await import(`../server/loops.mjs?fixture=${encodeURIComponent(dir)}`))
  } finally {
    if (previousData === undefined) delete process.env.WHEELHOUSE_DATA
    else process.env.WHEELHOUSE_DATA = previousData
  }
  const events = []
  const manager = createLoops({
    sessions: new Map(),
    sendPrompt: () => {},
    broadcast: (message) => events.push({ type: 'broadcast', message: structuredClone(message) }),
    run: async () => ({ code: 1, stdout: '' }),
  })
  return { manager, file, events }
}

test('loop changes flush before replacement and broadcast complete JSON', async (t) => {
  const { manager, file, events } = await loopFixture(t)
  fs.writeFileSync(file + '.tmp', '{"half":')
  const { fsyncSync, renameSync } = fs
  t.mock.method(fs, 'fsyncSync', (fd) => {
    events.push({ type: 'fsync' })
    return fsyncSync(fd)
  })
  const rename = t.mock.method(fs, 'renameSync', (from, to) => {
    events.push({ type: 'rename' })
    return renameSync(from, to)
  })
  let loop
  const operations = [
    () => { loop = manager.add({ instruction: 'Räksmörgås 🚢', trigger: { type: 'idle' } }) },
    () => manager.update(loop.id, { instruction: 'Ändrad 🚢', trigger: { type: 'idle' } }),
    () => manager.setActive(loop.id, false),
    () => manager.setActive(loop.id, true),
    () => manager.remove(loop.id),
  ]
  for (const operation of operations) {
    events.length = 0
    rename.mock.resetCalls()
    operation()
    assert.deepEqual(events.map(event => event.type), ['fsync', 'rename', 'broadcast'])
    assert.deepEqual(rename.mock.calls[0].arguments, [file + '.tmp', file])
    assert.equal(fs.readFileSync(file, 'utf8'), JSON.stringify(manager.list(), null, 2))
    assert.deepEqual(events[2].message, { type: 'loops', loops: manager.list() })
    assert.equal(fs.existsSync(file + '.tmp'), false)
  }
  assert.equal(fs.readFileSync(file, 'utf8'), '[]')
})

test('a loop save that cannot flush preserves the previous file and does not broadcast', async (t) => {
  const { manager, file, events } = await loopFixture(t)
  const previousBytes = fs.readFileSync(file, 'utf8')
  t.mock.method(fs, 'fsyncSync', () => { throw new Error('disk gone') })
  const close = t.mock.method(fs, 'closeSync')
  const rename = t.mock.method(fs, 'renameSync')
  assert.throws(() => manager.add({ instruction: 'save', trigger: { type: 'idle' } }), /disk gone/)
  assert.equal(close.mock.callCount(), 1)
  assert.equal(rename.mock.callCount(), 0)
  assert.equal(events.filter(event => event.type === 'broadcast').length, 0)
  assert.equal(fs.readFileSync(file, 'utf8'), previousBytes)
})

test('a loop save that cannot replace preserves the previous file and does not broadcast', async (t) => {
  const { manager, file, events } = await loopFixture(t)
  const previousBytes = fs.readFileSync(file, 'utf8')
  const fsync = t.mock.method(fs, 'fsyncSync')
  t.mock.method(fs, 'renameSync', () => { throw new Error('rename denied') })
  assert.throws(() => manager.add({ instruction: 'save', trigger: { type: 'idle' } }), /rename denied/)
  assert.equal(fsync.mock.callCount(), 1)
  assert.equal(events.filter(event => event.type === 'broadcast').length, 0)
  assert.equal(fs.readFileSync(file, 'utf8'), previousBytes)
})
