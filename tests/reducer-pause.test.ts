import { test, expect } from 'claude-code/testing'
import { reduce, initialState } from '../hooks/lib/reducer'
import type { Event, State } from '../hooks/lib/reducer'
import { CFG, end, at, kinds } from './helpers'

// Showing the pause (docs/deviations.md entry 23): while PAUSED, a main-agent answer's token count
// toasts a reminder at the soft threshold, at the hard threshold and at every 50k step past hard,
// once per step. CFG has soft 150000 and hard 300000.
const P = '/private/tmp/x/auto-compact/handoff.md'
const READY = `HANDOFF-READY: ${P} (12 lines)`
const PAUSE: Event = { type: 'command.pause' }
const RESET: Event = { type: 'reset' }
const RESUME_TAIL = ' Run /auto-compact:pause to resume.'
const toast = (text: string) => ({ type: 'toast', text })
const SOFT = (t: number) => toast(`Auto-compact is paused, and the context (${t} tokens) is past the soft threshold (150000).${RESUME_TAIL}`)
const HARD = (t: number) => toast(`Auto-compact is paused, and the context (${t} tokens) is past the hard threshold (300000).${RESUME_TAIL}`)
const OVER = (t: number, step: number) =>
  toast(`Auto-compact is paused, and the context (${t} tokens) is past ${step}, ${step - 300000} over the hard threshold (300000).${RESUME_TAIL}`)
const paused = (step = 0, over: Partial<State> = {}) => at('PAUSED', { pausedToastStep: step, ...over })

// Runs the turn ends in order from `s`; returns each one's effects and the last state.
function ends(s: State, events: Event[]): { state: State; effects: unknown[][] } {
  const effects: unknown[][] = []
  for (const e of events) {
    const r = reduce(s, e, CFG)
    s = r.state
    effects.push(r.effects)
  }
  return { state: s, effects }
}

// ---------- Reminder toasts ----------
test('soft once: the first reading at or past soft toasts, later ones below hard do not (entry 23)', () => {
  const r = ends(paused(), [end(150_000), end(200_000), end(299_999)])
  expect(r.effects).toEqual([[SOFT(150000)], [], []])
  expect(r.state.pausedToastStep).toBe(150000)
})
test('below soft does nothing (entry 23)', () => {
  const s = paused()
  const r = reduce(s, end(149_999), CFG)
  expect(r.state).toEqual(s); expect(r.effects).toEqual([])
})
test('hard once (entry 23)', () => {
  const r = ends(paused(150000), [end(300_000), end(349_999)])
  expect(r.effects).toEqual([[HARD(300000)], []])
  expect(r.state.pausedToastStep).toBe(300000)
})
test('each 50k step past hard toasts once (entry 23)', () => {
  const r = ends(paused(300000), [end(350_000), end(399_999), end(400_000)])
  expect(r.effects).toEqual([[OVER(350000, 350000)], [], [OVER(400000, 400000)]])
  expect(r.state.pausedToastStep).toBe(400000)
})
test('a jump past several steps gives one toast, for the highest step reached (entry 23)', () => {
  const r = ends(paused(), [end(420_000), end(449_999), end(450_000)])
  expect(r.effects).toEqual([[OVER(420000, 400000)], [], [OVER(450000, 450000)]])
  expect(r.state.pausedToastStep).toBe(450000)
})
test('pausing while over hard: the next answer toasts hard alone, not soft as well (entry 23)', () => {
  const p = reduce(at('WATCH'), PAUSE, CFG).state
  expect(reduce(p, end(320_000), CFG).effects).toEqual([HARD(320000)])
})
test('a reading below soft re-arms (a compaction or /clear made while paused) (entry 23)', () => {
  const r = ends(paused(400000), [end(149_999), end(420_000)])
  expect(r.effects).toEqual([[], [OVER(420000, 400000)]])
})
test('a reading between soft and hard does not re-arm (entry 23)', () => {
  const r = ends(paused(300000), [end(200_000), end(300_000)])
  expect(r.effects).toEqual([[], []])
  expect(r.state.pausedToastStep).toBe(300000)
})
test('resume re-arms (entry 23)', () => {
  const r = reduce(paused(400000), PAUSE, CFG)
  expect(r.state).toMatchObject({ phase: 'WATCH', pausedToastStep: 0 })
  // Paused again at once: the next answer past hard toasts again.
  expect(reduce(reduce(r.state, PAUSE, CFG).state, end(400_000), CFG).effects).toEqual([OVER(400000, 400000)])
})
test('reset in PAUSED re-arms and stays PAUSED (entry 23)', () => {
  const r = reduce(paused(400000), RESET, CFG)
  expect(r.state).toMatchObject({ phase: 'PAUSED', pausedToastStep: 0 })
})
test('a /now run from PAUSED neither toasts nor re-arms until a paused reading (entry 23)', () => {
  let s = reduce(paused(400000), { type: 'command.now', nowMs: 1000, tokens: 420_000 }, CFG).state
  const asked = reduce(s, end(420_000, { answer: READY }), CFG)
  expect(kinds(asked.effects)).not.toContain('toast')
  s = reduce(asked.state, { type: 'handoff.check', path: P, ok: true, nowMs: 2000, mtimeMs: 1500 }, CFG).state
  s = reduce(s, { type: 'compact.result', nowMs: 3000, result: { tokensBefore: 420000, tokensAfter: 20000 } }, CFG).state
  expect(s).toMatchObject({ phase: 'PAUSED', pausedToastStep: 400000 })
  const r = ends(s, [end(20_000), end(300_000)])
  expect(r.effects).toEqual([[], [HARD(300000)]])
})
test('no token count changes nothing (entry 23)', () => {
  for (const s of [paused(), paused(400000)]) {
    const r = reduce(s, end(undefined), CFG)
    expect(r.state).toEqual(s); expect(r.effects).toEqual([])
  }
})
test('subagent and non-answer turn ends do not toast (entry 23)', () => {
  const s = paused()
  for (const over of [{ isMainAgent: false }, { reason: 'aborted' as const }, { reason: 'refusal' as const }, { reason: 'error' as const }]) {
    const r = reduce(s, end(400_000, over), CFG)
    expect(r.state).toEqual(s); expect(r.effects).toEqual([])
  }
})
test('memory notices still show, after the toast (entry 23; ref 1.6 step 2)', () => {
  expect(kinds(reduce(paused(), end(400_000, { answer: 'MEMORY-WRITTEN: /m/a.md: r' }), CFG).effects)).toEqual(['toast', 'memoryNotice', 'memoryBand'])
})
test('outside PAUSED no reminder: WATCH and BACKOFF at 400k start a forced countdown (entry 23)', () => {
  for (const s of [at('WATCH'), at('BACKOFF', { backoff: { sinceMs: 0, turns: 1 } })]) {
    const r = reduce(s, end(400_000), CFG)
    expect(r.state).toMatchObject({ phase: 'COUNTDOWN', mode: 'forced', pausedToastStep: 0 })
    expect(kinds(r.effects)).toEqual(['banner', 'startCountdown'])
  }
})
test('soft equal to hard: the first step is the hard one (entry 23)', () => {
  const cfg = { ...CFG, softThreshold: 300_000 }
  expect(reduce(paused(), end(300_000), cfg).effects).toEqual([HARD(300000)])
  expect(reduce(paused(), end(299_999), cfg).effects).toEqual([])
})
test('initialState: no reminder given yet (entry 23)', () => {
  expect(initialState().pausedToastStep).toBe(0)
})
