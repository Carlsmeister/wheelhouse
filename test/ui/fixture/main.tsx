import React from 'react'
import { createRoot } from 'react-dom/client'
import '@xyflow/react/dist/style.css'
import '@xterm/xterm/css/xterm.css'
import '@wheelhouse/styles.css'
import '@wheelhouse/marin.css'
import '@wheelhouse/fork.css'

const trace: any[] = []
const record = (kind: string, data: any = {}) => trace.push({ t: performance.now(), kind, ...data })
let delayedKill = false
let rejectedKills = 0
let pendingKills: (() => void)[] = []
window.fetch = async (input, init) => {
  const url = String(input)
  record('mock-fetch', { url, method: init?.method || 'GET' })
  if (['/api/pty/synthetic-agent', '/api/pty/synthetic-gamma'].includes(url) && init?.method === 'DELETE') {
    if (delayedKill) await new Promise<void>((r) => pendingKills.push(r))
    if (rejectedKills > 0) { rejectedKills--; throw Error('Synthetic DELETE failure') }
    return new Response('{}', { headers: { 'content-type': 'application/json' } })
  }
  if (url === '/api/usage' && (!init?.method || init.method === 'GET')) return new Response(JSON.stringify({ claude: { days: {} }, codex: { days: {} }, scannedAt: 0 }))
  record('unexpected-transport', { url })
  throw Error('Unexpected transport blocked: ' + url)
}
const BlockedWebSocket = class { constructor() { record('blocked-websocket'); throw Error('WebSocket forbidden') } }
window.WebSocket = BlockedWebSocket as any
const { useStore } = await import('@wheelhouse/store')
const { TopBar } = await import('@wheelhouse/components/TopBar')
const { ConfirmSheet } = await import('@wheelhouse/components/Panels')
const base = useStore.getState()
let root: ReturnType<typeof createRoot> | null = null
let request = 0
const outcomes: any[] = []
const state = () => {
  const s = useStore.getState(), p = s.projects[0]
  return { ids: p?.workspaces.map((w) => w.id), names: p?.workspaces.map((w) => w.name), active: p?.activeWs, activeProject: s.active, projects: s.projects.map((p) => ({ path: p.path, ids: p.workspaces.map((w) => w.id), active: p.activeWs })), confirming: s.confirming?.title || null, toast: s.toast, inputs: [...document.querySelectorAll('.tab input')].map((e: any) => e.value) }
}
useStore.subscribe(() => record('state', state()))
const originalClose = base.closeWorkspace
const closeWorkspace = (id: string) => {
  const n = ++request; record('close-call', { id, request: n })
  const promise = originalClose(id)
  promise.then(() => outcomes.push({ id, request: n, status: 'fulfilled' }), (e) => outcomes.push({ id, request: n, status: 'rejected', error: String(e) }))
  return promise.then(() => record('close-resolve', { id, request: n }), (e) => { record('close-reject', { id, request: n, error: String(e) }); throw e })
}
const describe = (e: Element | null): any => e ? { tag: e.tagName, cls: e.getAttribute('class'), text: e.textContent?.slice(0, 60), tab: e.closest('.tab')?.textContent } : null
for (const type of ['pointerdown', 'mousedown', 'mouseup', 'click', 'dblclick']) document.addEventListener(type, (e: any) => record('event', { type, detail: e.detail, x: e.clientX, y: e.clientY, target: describe(e.target) }), true)
window.addEventListener('unhandledrejection', (e) => record('unhandledrejection', { error: String(e.reason) }))
window.addEventListener('error', (e) => record('uncaught-error', { error: e.message }))
function reset({ count = 3, active = 'a', agents = false, secondAgent = false, delay = false, sheet = true, reject = 0 } = {}) {
  root?.unmount()
  window.WebSocket = BlockedWebSocket as any
  pendingKills.splice(0).forEach((r) => r())
  delayedKill = delay
  rejectedKills = reject
  const nodes = agents ? [{ id: 'synthetic-agent', type: 'console', position: { x: 0, y: 0 }, data: { agent: 'codex', name: 'Synthetic', cwd: '/synthetic', epoch: 0 } }] : []
  const workspaces = ['a', 'b', 'c'].slice(0, count).map((id) => ({ id, name: { a: 'Alpha', b: 'Beta', c: 'Gamma' }[id], nodes: id === 'b' ? nodes : id === 'c' && secondAgent ? nodes.map((n) => ({ ...n, id: 'synthetic-gamma' })) : [], edges: [] }))
  const live = agents ? { 'synthetic-agent': { id: 'synthetic-agent', agent: 'codex', status: 'working', cwd: '/synthetic', paused: false } } : {}
  if (agents && secondAgent) Object.assign(live, { 'synthetic-gamma': { ...live['synthetic-agent'], id: 'synthetic-gamma' } })
  useStore.setState({ ...base, loaded: false, installed: [], projects: [{ path: '/synthetic', name: 'Synthetic', workspaces, activeWs: active, memories: [], openedAt: 0 }], active: '/synthetic', live, closeWorkspace,
    switchWorkspace: (id) => { record('switch-call', { id }); base.switchWorkspace(id) },
    renameWorkspace: (id, name) => { record('rename-call', { id, name }); base.renameWorkspace(id, name) },
    notify: (msg) => { record('notify-call', { msg }); base.notify(msg) },
  })
  trace.length = 0
  outcomes.length = 0
  root = createRoot(document.getElementById('root')!)
  root.render(<><TopBar />{sheet && <ConfirmSheet />}</>)
}
// Mount production card renderers without App's board-loading and persistence effects.
async function resetResize() {
  root?.unmount()
  const [{ ReactFlow }, { ConsoleNode }, { ShapeNode, SHAPE_DEFAULTS }, { BottomBar }] = await Promise.all([
    import('@xyflow/react'), import('@wheelhouse/components/ConsoleNode'),
    import('@wheelhouse/components/Shapes'), import('@wheelhouse/components/BottomBar'),
  ])
  window.WebSocket = class {
    readyState = 0
    onopen: ((event: Event) => void) | null = null
    onmessage: ((event: MessageEvent) => void) | null = null
    onclose: ((event: CloseEvent) => void) | null = null
    onerror: ((event: Event) => void) | null = null
    constructor(address: string) {
      const url = new URL(address)
      record('mock-websocket', { url: address })
      if (url.origin !== `ws://${location.host}` || url.pathname !== '/ws/pty' ||
          url.searchParams.get('id') !== 'synthetic-resize-console' || url.searchParams.get('cwd') !== '/synthetic') {
        record('unexpected-transport', { url: address })
        throw Error('Unexpected WebSocket blocked: ' + address)
      }
      queueMicrotask(() => { if (this.readyState === 0) { this.readyState = 1; this.onopen?.(new Event('open')) } })
    }
    send(data: string) { record('mock-websocket-send', { data }) }
    close() { this.readyState = 3; record('mock-websocket-close') }
  } as any
  const nodes = [
    { id: 'synthetic-resize-console', type: 'console', selected: true, position: { x: 100, y: 100 }, width: 400, height: 280, style: { width: 400, height: 280 }, data: { agent: 'codex', name: 'Synthetic resize console', cwd: '/synthetic', epoch: 0 } },
    { id: 'synthetic-resize-rectangle', type: 'shape', selected: true, position: { x: 600, y: 150 }, width: 240, height: 160, style: { width: 240, height: 160 }, data: { ...SHAPE_DEFAULTS, kind: 'rect' } },
  ]
  useStore.setState({ ...base, loaded: false, installed: [], live: {}, projects: [{ path: '/synthetic', name: 'Synthetic', workspaces: [{ id: 'resize', name: 'Resize', nodes, edges: [] }], activeWs: 'resize', memories: [], openedAt: 0 }], active: '/synthetic' })
  const nodeTypes = { console: ConsoleNode, shape: ShapeNode }
  function ResizeCanvas() {
    const cards = useStore((s) => s.projects[0].workspaces[0].nodes)
    return <div style={{ position: 'fixed', inset: 0 }}>
      <ReactFlow nodes={cards} edges={[]} nodeTypes={nodeTypes} onNodesChange={base.onNodesChange}
        defaultViewport={{ x: 0, y: 0, zoom: 1 }} onInit={(flow) => useStore.setState({ flow })} />
      <BottomBar />
    </div>
  }
  trace.length = 0
  outcomes.length = 0
  root = createRoot(document.getElementById('root')!)
  root.render(<ResizeCanvas />)
}
;(window as any).probe = { resetResize, reset, state, trace, outcomes, release: () => { record('release-kills', { count: pendingKills.length }); pendingKills.splice(0).forEach((r) => r()) }, pending: () => pendingKills.length, answer: (ok: boolean) => useStore.getState().confirming?.answer(ok), close: closeWorkspace,
  switchProject: () => {
    const p = useStore.getState().projects[0]
    useStore.setState((s) => ({ projects: [...s.projects, { ...p, path: '/synthetic-other', name: 'Other', activeWs: 'b' }], active: '/synthetic-other' }))
  },
  removeWorkspace: (id: string) => useStore.setState((s) => ({ projects: s.projects.map((p) => {
    if (p.path !== '/synthetic') return p
    const workspaces = p.workspaces.filter((w) => w.id !== id)
    return { ...p, workspaces, activeWs: p.activeWs === id ? workspaces[0]?.id : p.activeWs }
  }) })),
  geometry: () => [...document.querySelectorAll('.tab')].map((tab) => {
    const x = tab.querySelector('.x')!, svg = x.querySelector('svg')!
    const rect = (e: Element) => { const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height } }
    return { text: tab.textContent, active: tab.classList.contains('active'), hover: tab.matches(':hover'), tab: rect(tab), x: rect(x), svg: rect(svg), display: getComputedStyle(x).display }
  }) }
reset()
// Mount the production loops modal with the given saved loops (none shows the templates).
;(window as any).probe.resetLoops = async (loops: any[] = []) => {
  const { LoopsModal } = await import('@wheelhouse/components/LoopsModal')
  root?.unmount()
  useStore.setState({ ...base, loaded: false, loops, modal: 'loops' })
  root = createRoot(document.getElementById('root')!)
  root.render(<LoopsModal />)
}
