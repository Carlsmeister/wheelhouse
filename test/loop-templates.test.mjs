import { test } from 'node:test'
import assert from 'node:assert/strict'
import { TEMPLATES } from '../src/loopTemplates.ts'
import { validate } from '../server/loops.mjs'

// The body LoopForm's save sends for a template left at the form's defaults: run limit on at 10, no goal, every console.
const formBody = (t) => ({
  name: t.name,
  instruction: t.instruction.trim(),
  trigger: t.trigger === 'schedule' ? { type: 'schedule', everyMs: (t.minutes ?? 15) * 60000 } : t.trigger === 'idle' ? { type: 'idle' } : { type: 'output', pattern: t.pattern ?? '' },
  target: {},
  background: true,
  stop: { runs: 10 },
})

test('every shipped loop template saved with the form defaults passes validate', () => {
  assert.ok(TEMPLATES.length > 0)
  for (const t of TEMPLATES) assert.doesNotThrow(() => validate(formBody(t)), `template "${t.name}" is rejected`)
})

test('a template whose pattern matches its own instruction is rejected', () => {
  const bad = { name: 'Bad', about: '', instruction: 'The build FAILED.', trigger: 'output', pattern: 'FAILED' }
  assert.throws(() => validate(formBody(bad)), /matches the instruction itself/)
})
