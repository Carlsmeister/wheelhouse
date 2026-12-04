// Snapping (wheelhouse#68) is for dragging. React Flow's screenToFlowPosition snaps whenever the board does,
// so every call converting a pointer or a screen point to board coordinates opts out.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'

test('every screen-to-board conversion in src ignores snap-to-grid', () => {
  const src = new URL('../src/', import.meta.url)
  const calls = readdirSync(src, { recursive: true })
    .filter((file) => /\.tsx?$/.test(file))
    .flatMap((file) => [...readFileSync(new URL(file, src), 'utf8').matchAll(/screenToFlowPosition\(([^)]*)\)/g)].map((m) => ({ file, args: m[1] })))
  assert.ok(calls.length >= 10, `expected the ten calls at d1d2b23, found ${calls.length}`)
  for (const { file, args } of calls) assert.match(args, /\{ snapToGrid: false \}/, `${file}: screenToFlowPosition(${args})`)
})
