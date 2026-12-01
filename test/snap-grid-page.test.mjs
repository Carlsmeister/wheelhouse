// Snap-to-grid on the board (wheelhouse#68), through the built page and its own server with a throwaway HOME.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdtemp, mkdir, writeFile, stat, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { startServerFixture } from './helpers/server-fixture.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const PROJECT = os.tmpdir()
// A filled rectangle drags by its body. `measured` matches its size, so opening the board saves nothing.
const shape = (id, x, y, extra = {}) => ({
  id, type: 'shape', position: { x, y }, width: 160, height: 100, measured: { width: 160, height: 100 },
  data: { kind: 'rect', stroke: '#888888', fill: '#dddddd', strokeWidth: 2, dash: 'solid', round: true, opacity: 1, text: '' }, ...extra,
})
// x 200 and y 120 keep the windows clear of the toolbars and make the pan no multiple of the gap.
const ws = (id, nodes, extra = {}) => ({ id, name: id === 'w1' ? 'Main' : 'Second', nodes, edges: [], viewport: { x: 200, y: 120, zoom: 1 }, ...extra })
const board = (workspaces) => ({
  version: 1, revision: 1, active: PROJECT, presets: [],
  settings: { yolo: false, fontSize: 13, defaultAgent: 'claude', theme: 'light' },
  projects: [{ path: PROJECT, name: 'proj', activeWs: workspaces[0].id, memories: [], openedAt: 1, workspaces }],
})
const nodeOf = (saved, wsId, id) => saved.projects[0].workspaces.find((w) => w.id === wsId).nodes.find((n) => n.id === id)
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
let browser

before(async () => {
  const built = await stat(path.join(root, 'dist/index.html')).catch(() => null)
  for (const source of ['src/store.ts', 'src/components/BoardScreen.tsx'])
    if (!built || built.mtimeMs < (await stat(path.join(root, source))).mtimeMs) throw new Error('run npm run build first')
  browser = await chromium.launch({ headless: true })
})

after(async () => {
  await browser?.close()
})

// A page of the board in its own window, with every /api/state request and response it makes, once a window has rendered.
// Each response names the index of its request in `requests` (`sent`): responses can arrive out of order.
async function openPage(context, base) {
  const page = await context.newPage()
  const requests = []
  const responses = []
  const sentAt = new WeakMap()
  const isState = (url) => new URL(url).pathname === '/api/state'
  page.on('request', (request) => {
    if (!isState(request.url())) return
    sentAt.set(request, requests.length)
    requests.push({ method: request.method(), body: request.postData() })
  })
  page.on('response', (response) => {
    if (isState(response.url())) responses.push({ method: response.request().method(), status: response.status(), sent: sentAt.get(response.request()) })
  })
  await page.goto(base)
  await page.locator('.react-flow__node').first().waitFor()
  return { page, requests, responses }
}

// The board `saved` on disk in a throwaway HOME, served by its own server and open in a fresh browser context.
// restart() reopens the same HOME on a new server and page, as relaunching the app would.
async function openBoard(saved) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'snap-grid-page-'))
  const file = path.join(home, '.wheelhouse', 'state.json')
  const b = { home, file }
  const open = async () => {
    b.server = await startServerFixture({ root, home })
    b.context = await browser.newContext()
    Object.assign(b, await openPage(b.context, b.server.base))
  }
  const shut = async () => {
    await b.context?.close() // closes its pages
    b.context = undefined
    await b.server?.stop()
    b.server = undefined
  }
  b.close = async () => {
    await shut()
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
  b.restart = async () => {
    await shut()
    await open()
  }
  try {
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, JSON.stringify(saved))
    await open()
    return b
  } catch (error) {
    await b.close()
    throw error
  }
}

// Runs act, then returns the board on disk once the page has saved it: a PUT made after act started has
// answered 200, and 800 ms passed with every PUT answered. A drag can save midway; this waits for the last.
async function afterSave(b, act) {
  const puts = (list) => list.filter((r) => r.method === 'PUT')
  const earlier = b.requests.length // a save already in flight when act starts does not count
  await act()
  let sent = -1
  let quietSince = Date.now()
  for (const deadline = Date.now() + 15000; Date.now() < deadline; await pause(50)) {
    const answered = puts(b.responses)
    if (puts(b.requests).length !== sent || answered.length < puts(b.requests).length) {
      sent = puts(b.requests).length
      quietSince = Date.now()
    } else if (answered.some((r) => r.status === 200 && r.sent >= earlier) && Date.now() - quietSince >= 800) {
      return JSON.parse(readFileSync(b.file, 'utf8'))
    }
  }
  throw new Error('the board was never saved')
}

// Drags node `id` by dx, dy screen pixels, pressing 40 px in from the left and 10 px down (inside `at`, if given).
// React Flow starts a drag only past its 1 px threshold and anchors it there, so a 2 px nudge comes first:
// the window then travels exactly dx, dy. A freshly mounted canvas (the board opening, a workspace switch)
// can ignore a press for a few hundred ms even where the point already hits the node, so the drag goes on
// only once the node carries React Flow's `dragging` class; otherwise the press is released and tried again.
// A lost press is a click, which leaves an already selected node's selection as it was.
async function drag(page, id, dx, dy, at = '') {
  const node = page.locator(`.react-flow__node[data-id="${id}"]`)
  const target = at ? node.locator(at).first() : node
  for (let attempt = 1; attempt <= 5; attempt++) {
    await target.hover({ position: { x: 40, y: 10 } })
    const box = await target.boundingBox() // after hover: the box settles while the canvas does
    const x = box.x + 40
    const y = box.y + 10
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x + 2, y)
    const dragging = page.locator(`.react-flow__node.dragging[data-id="${id}"]`)
    const took = await dragging.waitFor({ timeout: 1000 }).then(() => true, () => false)
    if (took) {
      await page.mouse.move(x + 2 + dx, y + dy, { steps: 12 })
      await page.mouse.up()
      return
    }
    await page.mouse.up()
    await pause(250)
  }
  throw new Error(`lost drag: React Flow never started dragging ${id}`)
}

// Clicks node `id` (with `modifiers`) until it carries React Flow's `selected` class: a fresh canvas can ignore a
// click too. It never clicks a node already selected, since a Shift-click would unselect it. Five tries, then throws.
async function select(page, id, modifiers = []) {
  const selected = page.locator(`.react-flow__node.selected[data-id="${id}"]`)
  for (let attempt = 1; attempt <= 5; attempt++) {
    if (await selected.count()) return
    await page.locator(`.react-flow__node[data-id="${id}"]`).click({ modifiers, position: { x: 40, y: 10 } })
    await pause(250)
  }
  if (!(await selected.count())) throw new Error(`lost click: ${id} never became selected`)
}

// The screen position of one dot centre and the screen step between dots, read from the rendered <pattern>.
const dotsAt = (page) => page.evaluate(() => {
  const svg = document.querySelector('.react-flow__background')
  const pattern = svg.querySelector('pattern')
  const dot = pattern.querySelector('circle')
  const shift = pattern.patternTransform.baseVal.consolidate()?.matrix ?? { e: 0, f: 0 }
  const box = svg.getBoundingClientRect()
  return {
    x: box.left + pattern.x.baseVal.value + shift.e + dot.cx.baseVal.value,
    y: box.top + pattern.y.baseVal.value + shift.f + dot.cy.baseVal.value,
    step: pattern.width.baseVal.value,
  }
})

// How far v is from the nearest line of the lattice through origin with this step.
const offLattice = (v, origin, step) => { const r = (((v - origin) % step) + step) % step; return Math.min(r, step - r) }

test('with snapping off a dragged window lands where it is dropped', async () => {
  const b = await openBoard(board([ws('w1', [shape('s1', 103, 57)])])) // no snapToGrid field: off
  try {
    const saved = await afterSave(b, () => drag(b.page, 's1', 137, 71)) // zoom 1: screen pixels are board units
    const s1 = nodeOf(saved, 'w1', 's1')
    assert.ok(Math.abs(s1.position.x - 240) < 0.5 && Math.abs(s1.position.y - 128) < 0.5, JSON.stringify(s1.position))
  } finally { await b.close() }
})

for (const zoom of [0.5, 1.5])
  test(`with snapping on a dragged window's top-left corner lands on a dot at zoom ${zoom}`, async () => {
    const b = await openBoard(board([ws('w1', [shape('s1', 103, 57)], { snapToGrid: true, viewport: { x: 200, y: 120, zoom } })]))
    try {
      const saved = await afterSave(b, () => drag(b.page, 's1', 137, 71))
      const s1 = nodeOf(saved, 'w1', 's1')
      assert.notDeepEqual(s1.position, { x: 103, y: 57 })
      assert.equal(s1.position.x % 34, 0)
      assert.equal(s1.position.y % 34, 0)
      const dots = await dotsAt(b.page)
      const box = await b.page.locator('.react-flow__node[data-id="s1"]').boundingBox()
      assert.ok(offLattice(box.x, dots.x, dots.step) < 0.5 && offLattice(box.y, dots.y, dots.step) < 0.5, JSON.stringify({ box, dots }))
    } finally { await b.close() }
  })

for (const zoom of [0.5, 1.5])
  test(`with snapping on a dragged multi-selection keeps its spacing at zoom ${zoom}`, async () => {
    const b = await openBoard(board([ws('w1', [shape('s1', 103, 57), shape('s2', 301, 89)], { snapToGrid: true, viewport: { x: 200, y: 120, zoom } })]))
    try {
      await select(b.page, 's1')
      await select(b.page, 's2', ['Shift'])
      const saved = await afterSave(b, () => drag(b.page, 's1', 137, 71))
      const s1 = nodeOf(saved, 'w1', 's1')
      const s2 = nodeOf(saved, 'w1', 's2')
      assert.equal(s1.position.x % 34, 0) // s1 leads: React Flow snaps the first dragged node in board order and shifts the rest by as much
      assert.equal(s1.position.y % 34, 0)
      assert.ok(Math.abs(s2.position.x - s1.position.x - 198) <= 1 && Math.abs(s2.position.y - s1.position.y - 32) <= 1, JSON.stringify([s1.position, s2.position]))
    } finally { await b.close() }
  })

// One workspace, snapping on, zoom 1. 428 × 192 and the members' positions are gridLayout's frame and slots for two
// 160 × 100 members. g1 sits off the lattice on purpose: a member snapped relative to its group would land off the dots.
const GROUP = { id: 'g1', type: 'group', position: { x: 350, y: 245 }, style: { width: 428, height: 192 }, width: 428, height: 192, measured: { width: 428, height: 192 }, data: { label: 'Team', color: '#2369e8' } }
const grouped = () => board([ws('w1', [GROUP, shape('m1', 24, 68, { parentId: 'g1' }), shape('m2', 244, 68, { parentId: 'g1' }), shape('s3', 103, 57)], { snapToGrid: true })])

test('with snapping on a dragged group keeps its members where they sit inside it', async () => {
  const b = await openBoard(grouped())
  try {
    const saved = await afterSave(b, () => drag(b.page, 'g1', 137, 71, '.group-head'))
    const [g1, m1, m2] = ['g1', 'm1', 'm2'].map((id) => nodeOf(saved, 'w1', id))
    assert.notDeepEqual(g1.position, { x: 350, y: 245 })
    assert.deepEqual([g1.position.x % 34, g1.position.y % 34], [0, 0])
    assert.deepEqual([m1.parentId, m1.position, m2.parentId, m2.position], ['g1', { x: 24, y: 68 }, 'g1', { x: 244, y: 68 }])
  } finally { await b.close() }
})

test('with snapping on a window dropped into a group joins it', async () => {
  const b = await openBoard(grouped())
  try {
    const saved = await afterSave(b, () => drag(b.page, 's3', 340, 230)) // its centre lands inside g1
    const [g1, s3] = ['g1', 's3'].map((id) => nodeOf(saved, 'w1', id))
    assert.equal(s3.parentId, 'g1')
    assert.ok(g1.height > 192, `group height ${g1.height}`) // the group re-flowed to a second row for its third member
  } finally { await b.close() }
})

test('with snapping on a window dragged out of a group leaves it and lands on a dot', async () => {
  const b = await openBoard(grouped())
  try {
    const saved = await afterSave(b, () => drag(b.page, 'm2', 180, 0)) // its centre passes g1's right edge
    const m2 = nodeOf(saved, 'w1', 'm2')
    assert.equal(m2.parentId, undefined)
    assert.deepEqual([m2.position.x % 34, m2.position.y % 34], [0, 0]) // absolute (782, 306); snapped relative to g1 it would be (758, 313)
  } finally { await b.close() }
})

test('with snapping on dragging a member past its neighbour reorders the group', async () => {
  const b = await openBoard(grouped())
  try {
    const saved = await afterSave(b, () => drag(b.page, 'm1', 260, 0)) // snapped, its left edge sits at 296 inside g1, right of m2's 244
    const [m1, m2] = ['m1', 'm2'].map((id) => nodeOf(saved, 'w1', id))
    assert.deepEqual([m1.parentId, m1.position, m2.position], ['g1', { x: 244, y: 68 }, { x: 24, y: 68 }])
  } finally { await b.close() }
})

// The snap toggle in the zoom pill, and a workspace tab by its name (its accessible name ends with a console count).
const toggle = (page) => page.locator('.pill.zoom').getByRole('button', { name: 'Snap to grid' })
const tab = (page, name) => page.getByRole('button', { name: new RegExp(`^${name}`) })

test('the snap toggle sits in the zoom pill, is labelled, starts off and turns on from the keyboard', async () => {
  const b = await openBoard(board([ws('w1', [shape('s1', 103, 57)])]))
  try {
    assert.equal(await toggle(b.page).getAttribute('aria-pressed'), 'false')
    await b.page.getByTitle('Zoom in').focus()
    await b.page.keyboard.press('Tab')
    assert.equal(await toggle(b.page).evaluate((el) => el === document.activeElement), true)
    const saved = await afterSave(b, () => b.page.keyboard.press('Enter')) // Space is the board's push-to-talk on every button
    assert.equal(await toggle(b.page).getAttribute('aria-pressed'), 'true')
    assert.equal(saved.projects[0].workspaces[0].snapToGrid, true)
  } finally { await b.close() }
})

test('turning snapping on and off moves no window', async () => {
  const b = await openBoard(board([ws('w1', [shape('s1', 103, 57), shape('s2', 301, 89)])]))
  try {
    const boxes = () => Promise.all(['s1', 's2'].map((id) => b.page.locator(`.react-flow__node[data-id="${id}"]`).boundingBox()))
    const before = await boxes()
    for (const on of [true, false]) {
      const saved = await afterSave(b, () => toggle(b.page).click())
      assert.equal(saved.projects[0].workspaces[0].snapToGrid, on)
      assert.deepEqual([nodeOf(saved, 'w1', 's1').position, nodeOf(saved, 'w1', 's2').position], [{ x: 103, y: 57 }, { x: 301, y: 89 }])
      const now = await boxes()
      for (const [i, box] of now.entries())
        for (const key of ['x', 'y', 'width', 'height']) assert.ok(Math.abs(box[key] - before[i][key]) < 0.01, JSON.stringify({ before, now }))
    }
  } finally { await b.close() }
})

test('a board saved without the choice opens with snapping off in every workspace', async () => {
  const b = await openBoard(board([ws('w1', [shape('s1', 103, 57)]), ws('w2', [shape('s1', 103, 57)], { snapToGrid: 'yes' })])) // 'yes' is not true
  try {
    await pause(1000) // past the 400 ms save delay
    // whatever opening saved, it wrote no choice:
    for (const put of b.requests.filter((r) => r.method === 'PUT'))
      assert.deepEqual(JSON.parse(put.body).projects[0].workspaces.map((w) => w.snapToGrid), [undefined, 'yes'])
    assert.equal(await toggle(b.page).getAttribute('aria-pressed'), 'false')
    await tab(b.page, 'Second').click()
    assert.equal(await toggle(b.page).getAttribute('aria-pressed'), 'false')
    const saved = await afterSave(b, () => drag(b.page, 's1', 137, 71))
    const s1 = nodeOf(saved, 'w2', 's1')
    assert.ok(Math.abs(s1.position.x - 240) < 0.5 && Math.abs(s1.position.y - 128) < 0.5, JSON.stringify(s1.position)) // free: 'yes' is not on
  } finally { await b.close() }
})

test('the choice is saved per workspace and follows workspace switches and a restart', async () => {
  const b = await openBoard(board([ws('w1', [shape('s1', 103, 57)]), ws('w2', [shape('s1', 103, 57)])]))
  try {
    const on = await afterSave(b, () => toggle(b.page).click())
    assert.equal(on.projects[0].workspaces[0].snapToGrid, true)
    assert.notEqual(on.projects[0].workspaces[1].snapToGrid, true)
    await tab(b.page, 'Second').click()
    assert.equal(await toggle(b.page).getAttribute('aria-pressed'), 'false')
    const dragged = await afterSave(b, () => drag(b.page, 's1', 137, 71))
    const s1 = nodeOf(dragged, 'w2', 's1')
    assert.ok(Math.abs(s1.position.x - 240) < 0.5 && Math.abs(s1.position.y - 128) < 0.5, JSON.stringify(s1.position))
    await afterSave(b, () => tab(b.page, 'Main').click())
    assert.equal(await toggle(b.page).getAttribute('aria-pressed'), 'true')
    await b.restart() // a new server reads the saved file, and its page loads it through migrate()
    assert.equal(await toggle(b.page).getAttribute('aria-pressed'), 'true')
    await tab(b.page, 'Second').click()
    assert.equal(await toggle(b.page).getAttribute('aria-pressed'), 'false')
  } finally { await b.close() }
})
