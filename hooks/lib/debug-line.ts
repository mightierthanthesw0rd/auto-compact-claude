import { isHandoffPath, parseMarkers } from './markers'
import type { Config, Effect, Event, State } from './reducer'

type Val = string | number | boolean | null | undefined
const JSON_KEYS = new Set(['path', 'err', 'why'])

const v = (x: Val): string | number => (x === null || x === undefined ? '-' : typeof x === 'boolean' ? (x ? 1 : 0) : x)
const join = (pairs: [string, Val][]) => pairs.map(([k, x]) => `${k}=${v(x)}`).join(' ')

export function formatLoadLine(id: string, version: string, surface: string | undefined, cfg: Config): string {
  return join([['dbg id', id], ['load', 1], ['v', version], ['surface', surface], ['soft', cfg.softThreshold],
    ['hard', cfg.hardThreshold], ['turns', cfg.retryTurns], ['minutes', cfg.retryMinutes], ['countdown', cfg.countdownSeconds]])
}

const MARKER_WORDS = [['HANDOFF-READY', 'ready'], ['NOT-NOW', 'notnow'], ['MEMORY-WRITTEN', 'memory']] as const

export function formatEventLine(id: string, before: State, event: Event, after: State, effects: Effect[]): string {
  const tok = event.type === 'turn.complete' || event.type === 'command.now' ? event.tokens : undefined
  const pairs: [string, Val][] = [
    ['dbg id', id], ['ev', event.type], ['ph', `${before.phase}>${after.phase}`], ['mode', after.mode], ['step', after.compact],
    ['ask', after.askAttempts], ['nomark', after.noMarkerTurns], ['fail', after.failures], ['rej', after.rejections],
    ['cfail', after.compactFailures],
    ['guard', after.guard === null ? null : after.guard.baseline === null ? 'unset' : after.guard.baseline],
    ['backoff', after.backoff === null ? null : after.backoff.turns],
    ['good', after.lastGoodHandoff !== null], ['rtp', after.returnToPaused], ['asked', after.askTurnId !== null],
    ['held', after.held.length], ['wake', after.wake], ['wakeretry', after.wakeRetry], ['wakehold', after.wakeHold], ['missed', after.missed.length], ['notices', after.memoryNotices.length], ['focus', after.focus !== undefined],
    ['dropnoted', after.dropNoticed], ['tokask', after.tokensAtAsk], ['tok', tok],
  ]
  if (event.type === 'turn.complete') {
    const reply: unknown = event.answer
    let len: Val = null, markers = 'none', pathok: Val = null, near = false
    if (typeof reply === 'string') {
      len = reply.length
      const m = parseMarkers(reply)
      const found = { ready: m.handoffReady !== undefined, notnow: m.notNow !== undefined, memory: m.memoryWritten.length > 0 }
      const kinds = (['ready', 'notnow', 'memory'] as const).filter((k) => found[k])
      if (kinds.length) markers = kinds.join('+')
      if (m.handoffReady) pathok = isHandoffPath(m.handoffReady.path)
      const lower = reply.toLowerCase()
      // NOT-NOW is dropped on purpose when HANDOFF-READY was found (ref L880)
      near = MARKER_WORDS.some(([w, k]) => lower.includes(w.toLowerCase()) && !found[k] && !(k === 'notnow' && found.ready))
    }
    pairs.push(['reason', event.reason], ['main', event.isMainAgent], ['len', len], ['markers', markers], ['pathok', pathok], ['near', near])
  }
  const parts = join(pairs)
  const err = event.type === 'handler.error' ? ` err=${event.message == null ? '-' : JSON.stringify(event.message)}` : ''
  return `${parts}${err} fx=${effects.length ? effects.map((e) => e.type).join(',') : '-'}`
}

export function formatAdapterLine(id: string, kind: 'turn' | 'stat' | 'compact' | 'send' | 'box' | 'timer', fields: Record<string, Val>): string {
  const rest = Object.entries(fields).map(([k, x]) => {
    const val = JSON_KEYS.has(k) && x !== null && x !== undefined ? JSON.stringify(String(x)) : v(x)
    return `${k}=${val}`
  })
  return [`dbg id=${id}`, `kind=${kind}`, ...rest].join(' ')
}
