import assert from 'node:assert/strict'
import test from 'node:test'
import { runUI } from './fixture/driver.mjs'

// A new loop's form opens with the run limit on at 10; an edited saved loop keeps
// its own setting. Drives the production LoopsModal.
test('loop form defaults the run limit on for new loops and keeps a saved loop\'s setting', async () => {
  const result = await runUI(async (page) => {
    const failures = []
    const check = (ok, message) => { if (!ok) failures.push(message) }
    const mount = async (loops) => { await page.evaluate((l) => window.probe.resetLoops(l), loops); await page.locator('.loops-modal').waitFor() }
    const row = () => page.locator('.toggle-row').filter({ hasText: 'After a number of runs' })
    const limit = async () => ({
      on: await row().locator('.toggle').evaluate((e) => e.classList.contains('on')),
      field: await row().locator('input').count() ? await row().locator('input').inputValue() : null,
    })
    const saved = (stop) => [{ id: 'l1', name: 'Saved', instruction: 'go', trigger: { type: 'idle' }, stop, runs: 0, startedAt: 0, active: true }]
    const edit = async (stop) => {
      await mount(saved(stop))
      await page.locator('.loop-row .icon-btn').click()
      await page.getByRole('button', { name: 'Edit', exact: true }).click()
      return limit()
    }
    try {
      await mount([])
      await page.getByRole('button', { name: 'Start from scratch' }).click()
      let l = await limit()
      check(l.on && l.field === '10', `blank form: run limit on at 10, got ${JSON.stringify(l)}`)
      await row().locator('.toggle').click()
      l = await limit()
      check(!l.on && l.field === null, `switching off hides the field, got ${JSON.stringify(l)}`)

      await mount([])
      await page.locator('.tpl-card').first().click()
      l = await limit()
      check(l.on && l.field === '10', `template form: run limit on at 10, got ${JSON.stringify(l)}`)

      l = await edit({})
      check(!l.on && l.field === null, `saved loop without runs stays off, got ${JSON.stringify(l)}`)
      l = await edit({ runs: 10 })
      check(l.on && l.field === '10', `saved loop with runs: 10 stays on at 10, got ${JSON.stringify(l)}`)
    } catch (error) { failures.push(String(error)) }
    return { failures }
  })
  assert.deepEqual(result.failures, [])
})

// The server retires a loop at whichever stop condition comes first, so both
// summaries must name every active one, not just the goal.
test('loop summaries name every active stop condition', async () => {
  const result = await runUI(async (page) => {
    const failures = []
    const check = (ok, message) => { if (!ok) failures.push(message) }
    const mount = async (loops) => { await page.evaluate((l) => window.probe.resetLoops(l), loops); await page.locator('.loops-modal').waitFor() }
    try {
      await mount([])
      await page.getByRole('button', { name: 'Start from scratch' }).click()
      await page.getByPlaceholder('e.g. All tests pass and the README documents the new flag').fill('All tests pass')
      const form = await page.locator('.loop-foot .summary').innerText()
      check(form.includes('until Claude judges the goal met') && form.includes('for 10 runs'), `form summary names goal and 10 runs, got ${JSON.stringify(form)}`)

      await mount([{ id: 'l1', name: 'Saved', instruction: 'go', trigger: { type: 'idle' }, stop: { goal: { type: 'judge', text: 'done' }, runs: 10 }, runs: 0, startedAt: 0, active: true }])
      const row = await page.locator('.loop-row .what').first().innerText()
      check(row.includes('until Claude calls it met') && row.includes('for 10 runs'), `row summary names goal and 10 runs, got ${JSON.stringify(row)}`)
    } catch (error) { failures.push(String(error)) }
    return { failures }
  })
  assert.deepEqual(result.failures, [])
})
