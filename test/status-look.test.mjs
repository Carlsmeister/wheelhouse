import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cascade, read, rules } from './css.mjs'

const all = [...rules(read('src/styles.css')), ...rules(read('src/marin.css'))]
const dots = ['.status-pill.working .dot', '.subagent .sa-dot', '.handoff-pill .sa-dot', '.simple-status.working .dot', '.simple-steps li .dot']

test('Needs you takes a solid amber ring and an amber head', () => {
  assert.match(cascade(all, 'box-shadow').get('.console.needs'), /^0 0 0 2px var\(--needs\)/)
  assert.match(cascade(all, 'background').get('.console.needs .console-head'), /var\(--needs\)/)
})
test('a selected Needs you card keeps its amber ring inside the accent ring', () => {
  const selected = '.react-flow__node.selected .console.needs'
  assert.equal(cascade(all, 'border-color').get(selected), 'var(--needs)')
  assert.match(cascade(all, 'box-shadow').get(selected), /^0 0 0 2px var\(--needs\), 0 0 0 3px var\(--accent\)/)
})
test('the Needs you dot is a diamond, not only a colour', () => {
  const transform = cascade(all, 'transform')
  for (const s of ['.status-pill.needs .dot', '.simple-status.needs .dot']) assert.equal(transform.get(s), 'rotate(45deg)', s)
})
test('every work-in-progress dot breathes slowly', () => {
  const animation = cascade(all, 'animation')
  for (const s of dots) assert.match(animation.get(s) ?? '', /^pulse 2\.6s/, s)
})
test('no card width hides the status pill', () => {
  const hiding = all
    .filter((r) => r.decls.get('display') === 'none')
    .flatMap((r) => r.selectors)
    .filter((s) => s.includes('status-pill') && !s.endsWith(' .held'))
  assert.deepEqual(hiding, [])
})
test('a narrow card shortens the Auto-approve badge but never hides it', () => {
  const hidden = all.filter((r) => r.decls.get('display') === 'none').flatMap((r) => r.selectors)
  assert.ok(hidden.includes('.console-head .badge .more'))
  assert.deepEqual(hidden.filter((s) => /\.badge(\.yolo)?$/.test(s)), [])
})
test('Needs you never moves and keeps its ring under reduced motion', () => {
  const needs = ['.console.needs', '.status-pill.needs .dot', '.simple-status.needs .dot']
  for (const r of all.filter((r) => r.decls.has('animation') || r.decls.has('animation-name'))) {
    for (const s of needs) assert.ok(!r.selectors.includes(s), s)
  }
  assert.match(cascade(all, 'box-shadow', { reducedMotion: true }).get('.console.needs'), /^0 0 0 2px var\(--needs\)/)
})
test('every work-in-progress dot stops under reduced motion', () => {
  const still = cascade(all, 'animation', { reducedMotion: true })
  for (const s of dots) assert.equal(still.get(s), 'none', s)
})
