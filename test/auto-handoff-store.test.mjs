import { test } from 'node:test'
import assert from 'node:assert/strict'
import './helpers/store-hooks.mjs' // first: the store is imported after its hooks are in place
const { handoffs, replies, emit } = await import('./helpers/fake-api.mjs')
const { useStore } = await import('../src/store.ts')
useStore.getState().init()

let clock = 0
const WS = { 'another workspace': 'w-off', 'another project': 'w-q', 'the open workspace': 'w-open' }
const consoleNode = (id, name, agent) => ({ id, type: 'console', position: { x: 0, y: 0 }, data: { agent, name, dot: '#888', cwd: '/p', epoch: 0 } })
const session = (id, agent) => ({ id, agent, status: 'working', cwd: '/p', paused: false })

// A review wire from author to reviewer, placed by `where`; the open workspace is /p's w-open.
function board(where, data = {}, agent = 'claude') {
  handoffs.length = 0
  replies.length = 0
  clock = 0
  const ws = (id) => {
    const here = WS[where] === id
    return {
      id,
      name: id,
      nodes: here ? [consoleNode('author', 'Maya', agent), consoleNode('reviewer', 'Otto', agent)] : [],
      edges: here ? [{ id: 'e-review', type: 'handoff', source: 'author', target: 'reviewer', data: { auto: true, kind: 'review', maxRounds: 2, ...data } }] : [],
    }
  }
  useStore.setState({
    active: '/p',
    live: { author: session('author', agent), reviewer: session('reviewer', agent) },
    projects: [
      { path: '/p', name: 'p', workspaces: [ws('w-open'), ws('w-off')], activeWs: 'w-open', memories: [], openedAt: 0 },
      { path: '/q', name: 'q', workspaces: [ws('w-q')], activeWs: 'w-q', memories: [], openedAt: 0 },
    ],
  })
  return () =>
    useStore
      .getState()
      .projects.flatMap((p) => p.workspaces)
      .flatMap((w) => w.edges)
      .find((e) => e.id === 'e-review')
}

// The console finishes a turn, its hand-off settles, and it starts working again.
async function finish(id) {
  emit({ type: 'status', id, status: 'done', at: ++clock })
  await new Promise((resolve) => setTimeout(resolve, 0))
  emit({ type: 'status', id, status: 'working', at: ++clock })
}

for (const where of ['another workspace', 'another project', 'the open workspace'])
  test(`a review wire on ${where} stops after maxRounds`, async () => {
    const edge = board(where)
    for (let round = 0; round < 2; round++) { await finish('author'); await finish('reviewer') }
    await finish('author') // the wire is off: this done hands nothing on
    assert.deepEqual(handoffs.map((h) => h.mode), ['review', 'feedback', 'review', 'feedback'])
    assert.equal(edge().data.auto, false)
    assert.equal(edge().data.rounds, 0)
  })

test('an approved review on a workspace that is not open resets its rounds and stays automatic', async () => {
  const edge = board('another workspace', { rounds: 1 })
  replies.push({ ok: true, sent: true }, { ok: true, sent: false, approved: true })
  await finish('author'); await finish('reviewer')
  assert.equal(edge().data.rounds, 0)
  assert.equal(edge().data.auto, true)
})

test('an automatic hand-off sends the statusAt of the done it acts on', async () => {
  board('another workspace')
  await finish('author'); await finish('reviewer') // done at 1, then at 3
  assert.deepEqual(handoffs.map((h) => [h.mode, h.at]), [['review', 1], ['feedback', 3]])
})

test('a second tab whose review hand-offs come back duplicate stops the wire after maxRounds', async () => {
  const edge = board('another workspace')
  // Another tab already sent each of these, so the server answers this tab duplicate.
  for (let i = 0; i < 4; i++) replies.push({ ok: true, duplicate: true })
  for (let round = 0; round < 2; round++) { await finish('author'); await finish('reviewer') }
  await finish('author') // the wire is off: this done hands nothing on
  assert.deepEqual(handoffs.map((h) => h.mode), ['review', 'feedback', 'review', 'feedback'])
  assert.equal(edge().data.auto, false)
  assert.equal(edge().data.rounds, 0)
})

// #15: a hook-less agent's Done is estimated from its output, and its wires follow the same rules.
test("a review between hook-less agents sends each done's statusAt, counts a duplicate and stops after maxRounds", async () => {
  const edge = board('another workspace', {}, 'gemini')
  replies.push({ ok: true, sent: true }, { ok: true, duplicate: true }) // another tab sent the first feedback
  for (let round = 0; round < 2; round++) { await finish('author'); await finish('reviewer') }
  await finish('author') // the wire is off: this done hands nothing on
  assert.deepEqual(handoffs.map((h) => [h.mode, h.at]), [['review', 1], ['feedback', 3], ['review', 5], ['feedback', 7]])
  assert.equal(edge().data.auto, false)
  assert.equal(edge().data.rounds, 0)
})
