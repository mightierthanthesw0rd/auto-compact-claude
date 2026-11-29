import { initialState } from '../hooks/lib/reducer'
import type { Config, Effect, Event, Phase, State } from '../hooks/lib/reducer'

export const CFG: Config = { softThreshold: 150000, hardThreshold: 300000, retryTurns: 3, retryMinutes: 5, countdownSeconds: 5 }

export const end = (tokens: number | undefined, over: Partial<Extract<Event, { type: 'turn.complete' }>> = {}): Event =>
  ({ type: 'turn.complete', nowMs: 0, isMainAgent: true, reason: 'answer', answer: '', tokens, ...over })

export const at = (phase: Phase, over: Partial<State> = {}): State => ({ ...initialState(), phase, ...over })

export const kinds = (effects: Effect[]): string[] => effects.map(e => e.type)
