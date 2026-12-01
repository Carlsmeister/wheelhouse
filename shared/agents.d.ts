export type Agent = {
  id: string
  name: string
  sub: string
  cmd: string
  color: string
  hooks?: boolean
  notify?: boolean
  resume?: boolean
  configEnv?: string
}
export const AGENTS: Agent[]
export const agentById: (id: string) => Agent | undefined
export const exactStatus: (agent: Agent | undefined, status: string) => boolean
export const firesWires: (agent: Agent | undefined) => boolean
