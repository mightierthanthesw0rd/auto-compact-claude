import { test, expect } from 'claude-code/testing'
import { reduce } from '../hooks/lib/reducer'
import { CFG, end, at, kinds } from './helpers'

const start = (over = {}) => ({ type: 'turn.start', isMainAgent: true, text: 'hello', turnId: 't1', nowMs: 0, ...over }) as const
const cd = () => at('COUNTDOWN', { mode: 'normal', tokensAtAsk: 200000 })
const note = { file: 'f.md', rule: 'r' }

test('main-agent turn.start in COUNTDOWN: settle(WATCH), cancelTimers then banner(null) (ref 1.7.2, 2.6.9, 1.18)', () => {
  const r = reduce(cd(), start(), CFG)
  expect(r.state.phase).toBe('WATCH'); expect(r.state.mode).toBeNull(); expect(r.state.tokensAtAsk).toBeNull()
  expect(r.effects.slice(0, 2)).toEqual([{ type: 'cancelTimers' }, { type: 'banner', text: null }])
})
test('cancel by any cause, e.g. a plugin message (ref 1.7.2)', () => {
  const r = reduce(cd(), start({ text: 'The other plugin sent a message:\nhi' }), CFG)
  expect(r.state.phase).toBe('WATCH')
})
test('subagent turn.start in COUNTDOWN changes nothing (ref 1.7.2, 1.18)', () => {
  const s = cd(); const r = reduce(s, start({ isMainAgent: false }), CFG)
  expect(r.state).toEqual(s); expect(r.effects).toEqual([])
})
test('turn.start in WATCH does not cancel anything (ref 1.18)', () => {
  const r = reduce(at('WATCH'), start(), CFG)
  expect(r.state.phase).toBe('WATCH'); expect(kinds(r.effects)).not.toContain('cancelTimers')
})
test("Alden's message clears the memory band when showing (ref 1.18, 2.5)", () => {
  const r = reduce(at('WATCH', { memoryNotices: [note] }), start(), CFG)
  expect(r.state.memoryNotices).toEqual([]); expect(r.effects).toContainEqual({ type: 'memoryBand', notices: [] })
})
test('band not showing: no memoryBand effect (ref 1.18)', () => {
  expect(kinds(reduce(at('WATCH'), start(), CFG).effects)).not.toContain('memoryBand')
})
test('cancel in COUNTDOWN still clears the band, after the cancel (ref 2.6.7)', () => {
  const r = reduce({ ...cd(), memoryNotices: [note] }, start(), CFG)
  expect(r.state.phase).toBe('WATCH'); expect(r.state.memoryNotices).toEqual([]); expect(r.effects).toContainEqual({ type: 'memoryBand', notices: [] })
})
test("plugin's message does not clear the band (ref 1.18, 2.13 item 5)", () => {
  const s = at('WATCH', { memoryNotices: [note] })
  const r = reduce(s, start({ text: 'The other plugin sent a message:\nhi' }), CFG)
  expect(r.state.memoryNotices).toEqual([note]); expect(kinds(r.effects)).not.toContain('memoryBand')
})
test('subagent turn.start does not clear the band (ref 1.18)', () => {
  const s = at('WATCH', { memoryNotices: [note] }); const r = reduce(s, start({ isMainAgent: false }), CFG)
  expect(r.state.memoryNotices).toEqual([note])
})
test('countdown.done after the cancel is ignored (ref 1.7.2, 1.18)', () => {
  const s = reduce(cd(), start(), CFG).state
  const r = reduce(s, { type: 'countdown.done', nowMs: 0 }, CFG)
  expect(r.state).toEqual(s); expect(r.effects).toEqual([])
})
test('countdown.done in other phases is ignored (ref 1.7.2, 1.18)', () => {
  for (const p of ['WATCH', 'ASKING', 'COMPACTING', 'BACKOFF', 'PAUSED'] as const) {
    const s = at(p); const r = reduce(s, { type: 'countdown.done', nowMs: 0 }, CFG)
    expect(r.state).toEqual(s); expect(r.effects).toEqual([])
  }
})
test('countdown.done in COUNTDOWN: ASKING, banner(compacting) then submitAsk attempt 1 (ref 1.7.2)', () => {
  const r = reduce(cd(), { type: 'countdown.done', nowMs: 0 }, CFG)
  expect(r.state.phase).toBe('ASKING')
  expect(r.effects).toEqual([{ type: 'banner', text: '*** Auto-compacting: messages will queue ***' }, { type: 'submitAsk', mode: 'normal', focus: undefined, tokens: 200000, attempt: 1 }])
})
test('fresh countdown after a cancel: next turn end above soft starts one (ref 1.7.2)', () => {
  const s = reduce(cd(), start(), CFG).state
  const r = reduce(s, end(200000), CFG)
  expect(r.state.phase).toBe('COUNTDOWN'); expect(r.state.mode).toBe('normal')
  expect(r.effects).toEqual([{ type: 'banner', text: '*** Auto-compaction in 5s ***' }, { type: 'startCountdown', ms: 5000 }])
})
test('cancel of a countdown that began from BACKOFF asks again at next turn end above soft (ref 1.7.2)', () => {
  const s0 = at('BACKOFF', { backoff: { sinceMs: 0, turns: 1 } })
  const cdState = reduce(s0, end(500000), CFG).state            // hard: forced countdown (ref 1.18)
  expect(cdState.phase).toBe('COUNTDOWN')
  const w = reduce(cdState, start(), CFG).state
  expect(w.phase).toBe('WATCH'); expect(w.backoff).toBeNull(); expect(w.guard).toBeNull()
  expect(reduce(w, end(160000), CFG).state.phase).toBe('COUNTDOWN')
})
