// Which console states an agent signals exactly, and which the board estimates from its output.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { agentById, exactStatus, firesWires } from '../shared/agents.js'

const STATUSES = ['idle', 'working', 'needs', 'done', 'paused', 'stopped']
const exactOnes = (agent) => STATUSES.filter((status) => exactStatus(agent, status))

test('every state of a hooked agent is exact', () => {
  assert.deepEqual(exactOnes(agentById('claude')), STATUSES)
})

test("Codex's notifications make Needs you and Done exact", () => {
  assert.deepEqual(exactOnes(agentById('codex')), ['needs', 'done', 'paused', 'stopped'])
})

for (const id of ['gemini', 'shell']) {
  test(`only paused and stopped are exact for ${id}`, () => {
    assert.deepEqual(exactOnes(agentById(id)), ['paused', 'stopped'])
  })
}

test('only paused and stopped are exact for an unknown agent', () => {
  assert.deepEqual(exactOnes(undefined), ['paused', 'stopped'])
})

// Wire firing for agents without hooks is #15's: a Codex Done must not hand work on by itself.
test('the catalogue lets only hooked agents fire wires: Claude yes, Codex and an unknown agent no', () => {
  assert.equal(firesWires(agentById('claude')), true)
  assert.equal(firesWires(agentById('codex')), false)
  assert.equal(firesWires(undefined), false)
})
