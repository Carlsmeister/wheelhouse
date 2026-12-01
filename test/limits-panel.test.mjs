// The usage panel's wording for plan limits (src/limits.ts runs as-is under Node's TypeScript type stripping).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ago, limitsNote, limitsStatus, settleLimits, startLimits } from '../src/limits.ts'

const now = 1_800_000_000_000
const data = (over = {}) => ({ at: now - 120_000, plan: null, limits: [{ title: 'Current session', pct: 37, resets: '1:49am' }], insights: [], unavailable: null, ...over })
const none = (unavailable) => data({ limits: [], unavailable })

test('limitsStatus: refreshing first, then the failure with its reason and the age of kept figures, then the update time', () => {
  assert.equal(limitsStatus(undefined, now), 'not read yet')
  assert.equal(limitsStatus({ data: null, error: null, busy: true }, now), 'refreshing…')
  assert.equal(limitsStatus({ data: data(), error: 'claude did not start', busy: true }, now), 'refreshing…')
  assert.equal(limitsStatus({ data: data(), error: null, busy: false }, now), 'updated 2 min ago')
  assert.equal(limitsStatus({ data: null, error: 'claude did not start', busy: false }, now), 'failed: claude did not start')
  assert.equal(limitsStatus({ data: data(), error: 'claude did not start', busy: false }, now), 'failed: claude did not start · showing figures from 2 min ago')
  assert.equal(limitsStatus({ data: none({ reason: 'trust', detail: 'T' }), error: 'claude did not start', busy: false }, now), 'failed: claude did not start')
})

test('limitsNote: figures need no note', () => {
  assert.equal(limitsNote('claude', 'Claude', { data: data(), error: null, busy: false }, true), null)
})

test('limitsNote: Claude trust and sign-in offer the setup console, Codex does not', () => {
  const trust = { data: none({ reason: 'trust', detail: 'T', folder: '/d/usage-probe' }), error: null, busy: false }
  assert.deepEqual(limitsNote('claude', 'Claude', trust, true), { text: 'T', setup: true })
  const out = () => ({ data: none({ reason: 'signed-out', detail: 'S' }), error: null, busy: false })
  assert.deepEqual(limitsNote('claude', 'Claude', out(), true), { text: 'S', setup: true })
  assert.deepEqual(limitsNote('codex', 'Codex', out(), true), { text: 'S', setup: false })
  assert.deepEqual(limitsNote('claude', 'Claude', { data: none({ reason: 'no-plan', detail: 'N' }), error: null, busy: false }, true), { text: 'N', setup: false })
})

test('limitsNote: unsupported, not installed, failed, reading and unread each say so', () => {
  assert.deepEqual(limitsNote('gemini', 'Gemini', undefined, true), { text: "Wheelhouse has no supported source for Gemini's plan limits.", setup: false })
  assert.deepEqual(limitsNote('codex', 'Codex', undefined, false), { text: "Codex isn't installed here, so its plan limits can't be read.", setup: false })
  assert.deepEqual(limitsNote('claude', 'Claude', { data: null, error: 'E', busy: false }, true), { text: "Plan limits couldn't be read: E", setup: false })
  assert.deepEqual(limitsNote('claude', 'Claude', { data: null, error: null, busy: true }, true), { text: 'Reading plan limits…', setup: false })
  assert.deepEqual(limitsNote('claude', 'Claude', { data: null, error: null, busy: false }, true), { text: "Plan limits haven't been read yet.", setup: false })
})

test('settleLimits drops an answer for an account no longer in use', () => {
  const s = { data: null, error: null, busy: true, profile: 'b' }
  assert.equal(settleLimits(s, 'a', { data: data() }), s)
  assert.deepEqual(settleLimits(s, 'b', { data: data() }), { data: data(), error: null, busy: false, profile: 'b' })
  const kept = { data: data(), error: null, busy: true, profile: '' }
  assert.deepEqual(settleLimits(kept, '', { error: 'E' }), { data: data(), error: 'E', busy: false, profile: '' })
})

test('startLimits keeps figures for a refresh of the same account and drops them for another', () => {
  const failed = { data: data(), error: 'E', busy: false, profile: 'a' }
  assert.deepEqual(startLimits(failed, 'a'), { data: data(), error: 'E', busy: true, profile: 'a' })
  assert.deepEqual(startLimits(failed, 'b'), { data: null, error: null, busy: true, profile: 'b' })
})

test('ago keeps its wording', () => {
  assert.equal(ago(now - 10_000, now), 'just now')
  assert.equal(ago(now - 7_200_000, now), '2 h ago')
})
