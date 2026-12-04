import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cascade, isGlow, read, rules } from './css.mjs'

const marin = rules(read('src/marin.css'))
const moving = (r) => ['animation', 'animation-name'].some((p) => r.decls.has(p) && r.decls.get(p) !== 'none')
const reduced = (r) => r.media.includes('prefers-reduced-motion: reduce')
const animated = marin.filter((r) => !reduced(r) && moving(r)).flatMap((r) => r.selectors)
const stilled = new Set(marin.filter((r) => reduced(r) && r.decls.get('animation') === 'none').flatMap((r) => r.selectors))

test("the fork turns the orb's colour layer", () => {
  for (const s of ['.commandbar .orb::before', '.orch .orb::before']) assert.ok(animated.includes(s), s)
})
test("the orb's light and rim stay put while its colour turns", () => {
  for (const s of ['.commandbar .orb', '.orch .orb', '.commandbar .orb::after', '.orch .orb::after']) assert.ok(!animated.includes(s), s)
})
test('the working card keeps only its entrance', () => {
  assert.equal(cascade(marin, 'animation').get('.console.working'), 'console-in 0.26s var(--spring) both')
})
test('every animation the fork adds stops under reduced motion', () => {
  for (const s of animated) assert.ok(stilled.has(s), s)
})
test("the Working dot's pulse stops under reduced motion too", () => {
  assert.ok(stilled.has('.status-pill.working .dot'))
})
test('a selected working card keeps its accent ring with a still glow', () => {
  const value = cascade(marin, 'box-shadow').get('.react-flow__node.selected .console.working')
  assert.match(value, /^0 0 0 1px var\(--accent\)/)
  assert.ok(isGlow(value))
})
test('a working card, selected or not, keeps a still glow when motion is reduced', () => {
  const still = cascade([...rules(read('src/styles.css')), ...marin], 'box-shadow', { reducedMotion: true })
  for (const s of ['.console.working', '.react-flow__node.selected .console.working']) assert.ok(isGlow(still.get(s)), s)
})
