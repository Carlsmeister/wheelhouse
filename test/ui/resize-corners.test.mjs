import assert from 'node:assert/strict'
import test from 'node:test'
import { runUI } from './fixture/driver.mjs'

// The generic bar class translated bottom handles a second time. These DOM
// measurements catch that CSS collision on production card renderers.
test('selected card corners align while the bottom bar stays centered', async () => {
  const result = await runUI(async (page) => {
    const failures = [], checkpoints = [], errors = []
    page.on('pageerror', (error) => errors.push(String(error)))
    const check = (ok, message) => { if (!ok) failures.push(message) }
    for (const [width, height] of [[1440, 900], [1100, 800]]) {
      await page.setViewportSize({ width, height })
      await page.evaluate(() => window.probe.resetResize())
      await page.waitForFunction(() => {
        const nodes = [...document.querySelectorAll('.react-flow__node.selected')]
        return nodes.length === 2 && nodes.every((node) => {
          const r = node.getBoundingClientRect()
          const handles = [...node.querySelectorAll('.react-flow__resize-control.handle')]
          return r.width > 0 && r.height > 0 && handles.length === 4 && handles.every((h) => h.getBoundingClientRect().width > 0 && getComputedStyle(h).visibility === 'visible')
        }) && window.probe.trace.some((e) => e.kind === 'mock-websocket')
      })
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
      const value = await page.evaluate(() => {
        const rect = (e) => {
          const r = e.getBoundingClientRect()
          return { x: r.x, y: r.y, width: r.width, height: r.height, right: r.right, bottom: r.bottom }
        }
        const control = document.querySelector('button[title="Start one more agent"]')
        const bar = control?.closest('.chips')?.parentElement?.parentElement
        const nodes = [...document.querySelectorAll('.react-flow__node.selected')].map((node) => ({
          id: node.dataset.id, rect: rect(node),
          corners: [...node.querySelectorAll('.react-flow__resize-control.handle')].map((handle) => ({
            bottom: handle.classList.contains('bottom'), right: handle.classList.contains('right'),
            rect: rect(handle), transform: getComputedStyle(handle).transform, translate: getComputedStyle(handle).translate,
          })),
        }))
        const transform = getComputedStyle(document.querySelector('.react-flow__viewport')).transform
        return { nodes, zoom: new DOMMatrix(transform).a, transform, bar: bar ? rect(bar) : null,
          controls: bar ? [...bar.querySelectorAll('.chip')].map((e) => ({ rect: rect(e), display: getComputedStyle(e).display })) : [], trace: window.probe.trace.slice() }
      })
      checkpoints.push({ width, height, ...value })
      const label = `${width}x${height}`
      check(value.nodes.length === 2, `${label}: two selected cards`)
      check(value.zoom === 1, `${label}: zoom is 100%`)
      for (const node of value.nodes) {
        check(node.rect.width > 0 && node.rect.height > 0, `${label}/${node.id}: positive card dimensions`)
        check(node.corners.length === 4 && node.corners.filter((c) => c.bottom).length === 2, `${label}/${node.id}: all four corners and two bottom handles`)
        for (const corner of node.corners) {
          const x = corner.rect.x + corner.rect.width / 2, y = corner.rect.y + corner.rect.height / 2
          const dx = x - (corner.right ? node.rect.right : node.rect.x)
          const dy = y - (corner.bottom ? node.rect.bottom : node.rect.y)
          check(corner.rect.width > 0 && corner.rect.height > 0 && Number.isFinite(dx) && Number.isFinite(dy), `${label}/${node.id}: finite visible handle geometry`)
          check(Math.abs(dx) <= 0.5 && Math.abs(dy) <= 0.5, `${label}/${node.id}/${corner.bottom ? 'bottom' : 'top'}-${corner.right ? 'right' : 'left'}: offset ${dx},${dy} px`)
        }
      }
      check(!!value.bar, `${label}: actual bottom bar is present`)
      if (value.bar) {
        const b = value.bar
        check(b.width > 0 && b.height > 0 && b.x >= 0 && b.y >= 0 && b.right <= width && b.bottom <= height, `${label}: bottom bar contained in viewport`)
        check(Math.abs(b.x + b.width / 2 - width / 2) <= 0.5, `${label}: bottom bar horizontally centered`)
        check(Math.abs(height - b.bottom - 16) <= 0.5, `${label}: bottom bar gap is 16px`)
        check(value.controls.length > 0 && value.controls.every((c) => c.display !== 'none' && c.rect.width > 0 && c.rect.height > 0 && c.rect.x >= 0 && c.rect.y >= 0 && c.rect.right <= width && c.rect.bottom <= height), `${label}: bar controls visible and contained`)
      }
      check(!value.trace.some((e) => ['unexpected-transport', 'blocked-websocket', 'uncaught-error', 'unhandledrejection'].includes(e.kind)), `${label}: no unexpected transport or uncaught errors`)
    }
    await page.evaluate(() => window.probe.reset())
    const blocked = await page.evaluate(() => {
      try { new WebSocket(`ws://${location.host}/ws/pty?id=synthetic-resize-console&cwd=/synthetic`); return false } catch { return true }
    })
    check(blocked, 'workspace reset restores strict WebSocket blocker')
    check(errors.length === 0, `no page errors: ${errors.join('; ')}`)
    return { failures, checkpoints, errors }
  })
  console.log(JSON.stringify(result))
  assert.deepEqual(result.failures, [])
})
