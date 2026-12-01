import React from 'react'
import { createRoot } from 'react-dom/client'
import { ReactFlow, ReactFlowProvider } from '@xyflow/react'
import { ConsoleNode } from '../../../src/components/ConsoleNode'
import { useStore } from '../../../src/store'
import '@xyflow/react/dist/style.css'
import '@xterm/xterm/css/xterm.css'
import '../../../src/styles.css'

class FakeSocket {
  static OPEN = 1
  readyState = 1
  onopen?: (event: object) => void
  onmessage?: (event: { data: string }) => void
  constructor() { queueMicrotask(() => this.onopen?.({})) }
  send() {}
  close() { this.readyState = 3 }
}
window.WebSocket = FakeSocket as unknown as typeof WebSocket
const fetches: string[] = []
window.fetch = async (input) => {
  fetches.push(String(input))
  throw new Error('External transport disabled in synthetic fixture')
}

const restarts: string[] = []
const consoleNode = (id: string, x: number, name: string) => ({ id, type: 'console', position: { x, y: 20 }, style: { width: 520, height: 360 }, data: { agent: 'shell', name, dot: '#fff', cwd: '/synthetic', epoch: 0 } })
const nodes = [
  consoleNode('a', 20, 'Synthetic console A'),
  consoleNode('b', 600, 'Synthetic console B'),
  { id: 'p', type: 'page', position: { x: 20, y: 420 }, style: { width: 520, height: 240 }, data: {} },
]
const live = (id: string) => ({ id, agent: 'shell', cwd: '/synthetic', status: 'idle', statusAt: 0, paused: false })
useStore.setState({
  loaded: false,
  active: '/synthetic',
  projects: [{ path: '/synthetic', name: 'Synthetic', activeWs: 'w', workspaces: [{ id: 'w', name: 'Synthetic', nodes, edges: [], viewport: { x: 0, y: 0, zoom: 1 } }], memories: [] }],
  live: { a: live('a'), b: live('b') },
  restartConsole: async (id) => { restarts.push(id) },
})

function PageCard() {
  return <iframe className="nodrag nowheel" title="Synthetic page" srcDoc="<p>Synthetic page</p>" style={{ width: '100%', height: '100%', background: '#fff', border: 0 }} />
}

function App() {
  const ns = useStore(s => s.projects[0].workspaces[0].nodes)
  return <div style={{ width: 1280, height: 720 }}><ReactFlow nodes={ns} edges={[]} nodeTypes={{ console: ConsoleNode, page: PageCard }} defaultViewport={{ x: 0, y: 0, zoom: 1 }} /></div>
}
createRoot(document.getElementById('root')!).render(<ReactFlowProvider><App /></ReactFlowProvider>)

const fixture = {
  ready: () => document.querySelectorAll('[data-id="a"] .agent-switch, [data-id="b"] .agent-switch').length === 2 && document.querySelector<HTMLIFrameElement>('[data-id="p"] iframe')?.contentDocument?.body?.textContent === 'Synthetic page',
  node: (id: string) => {
    const { agent, profile, epoch } = useStore.getState().projects[0].workspaces[0].nodes.find(n => n.id === id)!.data
    return { agent, profile: profile ?? null, epoch }
  },
  restarts: () => restarts.slice(),
  fetches: () => fetches.slice(),
}
Object.assign(window, { agentMenuFixture: fixture })
