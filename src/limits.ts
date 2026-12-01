// What the usage panel says about one agent's plan limits: freshness, and why figures are missing.
// Type imports only, so `node --test` loads this file as-is.
import type { Limits } from './api'

export type LimitsAgent = 'claude' | 'codex'
export const LIMITS_AGENTS: LimitsAgent[] = ['claude', 'codex']
// profile: the account this state was read from ('' for your sign-in).
export type LimitsState = { data: Limits | null; error: string | null; busy: boolean; profile: string }

export const ago = (t: number, now = Date.now()) => {
  const s = Math.round((now - t) / 1000)
  return s < 30 ? 'just now' : s < 3600 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`
}

// A read starting: a refresh keeps its figures; another account's figures go, since the caption names the account.
export const startLimits = (s: LimitsState, profile: string): LimitsState =>
  s.profile === profile ? { ...s, busy: true } : { data: null, error: null, busy: true, profile }

// An answer for an account no longer in use settles into nothing; a failed read keeps the figures it had.
export function settleLimits(s: LimitsState, profile: string, read: { data: Limits } | { error: string }): LimitsState {
  if (s.profile !== profile) return s
  return 'data' in read ? { ...s, data: read.data, error: null, busy: false } : { ...s, error: read.error, busy: false }
}

export function limitsStatus(s: LimitsState | undefined, now = Date.now()): string {
  if (!s) return 'not read yet'
  if (s.busy) return 'refreshing…'
  if (s.error) return `failed: ${s.error}${s.data?.limits.length ? ` · showing figures from ${ago(s.data.at, now)}` : ''}`
  if (s.data) return `updated ${ago(s.data.at, now)}`
  return 'not read yet'
}

// The sentence shown instead of figures, or null when there are figures. setup: offer Claude's setup console.
export function limitsNote(agent: string, name: string, s: LimitsState | undefined, installed: boolean): { text: string; setup: boolean } | null {
  if (!LIMITS_AGENTS.includes(agent as LimitsAgent)) return { text: `Wheelhouse has no supported source for ${name}'s plan limits.`, setup: false }
  if (!installed) return { text: `${name} isn't installed here, so its plan limits can't be read.`, setup: false }
  if (s?.data?.limits.length) return null
  const gap = s?.data?.unavailable
  if (gap) return { text: gap.detail, setup: agent === 'claude' && (gap.reason === 'trust' || gap.reason === 'signed-out') }
  if (s?.error) return { text: `Plan limits couldn't be read: ${s.error}`, setup: false }
  if (s?.busy) return { text: 'Reading plan limits…', setup: false }
  return { text: "Plan limits haven't been read yet.", setup: false }
}
