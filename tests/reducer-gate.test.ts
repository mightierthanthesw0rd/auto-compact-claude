import { test, expect } from 'claude-code/testing'
import { reduce, normalizeConfig } from '../hooks/lib/reducer'
import { CFG, end, at, kinds } from './helpers'

const run = (tokens: number | undefined, over = {}, st = at('WATCH')) => reduce(st, end(tokens, over), CFG)
const countdownBanner = { type: 'banner', text: '*** Auto-compaction in 5s ***' } // ref 1.7.1, B.3

// ref 1.7.1 steps 2-3, 1.18: soft and hard boundaries
test('WATCH below soft (N-1): nothing (ref 1.18)', () => {
  const r = run(149999)
  expect(r.state.phase).toBe('WATCH'); expect(r.effects).toEqual([])
})
for (const [name, t, mode] of [['soft (N)', 150000, 'normal'], ['soft+1', 150001, 'normal'], ['hard-1', 299999, 'normal'], ['hard (N)', 300000, 'forced'], ['hard+1', 300001, 'forced']] as const) {
  test(`WATCH at ${name}: ${mode} countdown (ref 1.7.1, 1.18)`, () => {
    const r = run(t)
    expect(r.state.phase).toBe('COUNTDOWN'); expect(r.state.mode).toBe(mode)
    expect(r.state.tokensAtAsk).toBe(t)
    expect(r.effects).toEqual([countdownBanner, { type: 'startCountdown', ms: 5000 }])
  })
}
test('countdown clears guard and backoff, askAttempts 0 (ref 1.7.1, 1.7.2)', () => {
  const r = run(200000, {}, at('WATCH', { backoff: { sinceMs: 0, turns: 2 } }))
  expect(r.state.guard).toBeNull(); expect(r.state.backoff).toBeNull(); expect(r.state.askAttempts).toBe(0)
})

// ref 1.6 step 1, 1.7.1: missing token count
test('WATCH no token count: nothing (ref 1.18, 1.7.1)', () => {
  const r = run(undefined)
  expect(r.state.phase).toBe('WATCH'); expect(r.effects).toEqual([])
})

// ref 1.6 step 1: filter
test('subagent turn end: untouched, no effects (ref 1.6 step 1)', () => {
  const s = at('WATCH'); const r = run(400000, { isMainAgent: false }, s)
  expect(r.state).toEqual(s); expect(r.effects).toEqual([])
})
for (const reason of ['aborted', 'refusal', 'error'] as const) {
  test(`reason ${reason}: untouched, no effects (ref 1.6 step 1)`, () => {
    const s = at('WATCH'); const r = run(400000, { reason }, s)
    expect(r.state).toEqual(s); expect(r.effects).toEqual([])
  })
}

// ref 1.7.1 loop guard
test('guard baseline null: store baseline, no ask even above hard (ref 1.7.1, 1.18)', () => {
  const r = run(400000, {}, at('WATCH', { guard: { baseline: null } }))
  expect(r.state.phase).toBe('WATCH'); expect(r.state.guard).toEqual({ baseline: 400000 }); expect(r.effects).toEqual([])
})
test('guard baseline null, below soft: baseline still stored (ref 1.7.1)', () => {
  const r = run(1000, {}, at('WATCH', { guard: { baseline: null } }))
  expect(r.state.guard).toEqual({ baseline: 1000 })
})
test('guard: baseline+50k-1 does nothing (ref 1.7.1)', () => {
  const s = at('WATCH', { guard: { baseline: 160000 } }); const r = run(209999, {}, s)
  expect(r.state.phase).toBe('WATCH'); expect(r.state.guard).toEqual({ baseline: 160000 }); expect(r.effects).toEqual([])
})
test('guard: baseline+50k falls through to normal countdown, clears guard (ref 1.7.1)', () => {
  const r = run(210000, {}, at('WATCH', { guard: { baseline: 160000 } }))
  expect(r.state.phase).toBe('COUNTDOWN'); expect(r.state.mode).toBe('normal'); expect(r.state.guard).toBeNull()
})
test('guard: baseline+50k+1 asks too (ref 1.7.1)', () => {
  expect(run(210001, {}, at('WATCH', { guard: { baseline: 160000 } })).state.phase).toBe('COUNTDOWN')
})
test('guard held back hard ask below baseline+50k (ref 1.7.1)', () => {
  const r = run(350000, {}, at('WATCH', { guard: { baseline: 320000 } }))
  expect(r.state.phase).toBe('WATCH'); expect(r.effects).toEqual([])
})
test('guard passed at +50k and tokens at hard: forced (ref 1.18)', () => {
  const r = run(370000, {}, at('WATCH', { guard: { baseline: 320000 } }))
  expect(r.state.mode).toBe('forced')
})
test('guard set, no token count: nothing, baseline stays null (ref 1.7.1)', () => {
  const r = run(undefined, {}, at('WATCH', { guard: { baseline: null } }))
  expect(r.state.guard).toEqual({ baseline: null }); expect(r.effects).toEqual([])
})

// ref 1.5 normalizeConfig
test('normalizeConfig: empty gives defaults (ref 1.5)', () => {
  expect(normalizeConfig({})).toEqual({ softThreshold: 200000, hardThreshold: 350000, retryTurns: 3, retryMinutes: 5, countdownSeconds: 20 })
})
test('normalizeConfig: valid values kept, non-integers as given (ref 1.5)', () => {
  expect(normalizeConfig({ softThreshold: 1000.5, retryTurns: 7 })).toMatchObject({ softThreshold: 1000.5, retryTurns: 7, hardThreshold: 350000 })
})
test('normalizeConfig: numeric string falls back to default (ref 1.5, 2.17)', () => {
  expect(normalizeConfig({ softThreshold: '30000' }).softThreshold).toBe(200000)
})
test('normalizeConfig: 0 falls back (ref 1.5)', () => {
  expect(normalizeConfig({ softThreshold: 0, retryMinutes: 0 })).toMatchObject({ softThreshold: 200000, retryMinutes: 5 })
})
test('normalizeConfig: negative falls back (ref 1.5)', () => {
  expect(normalizeConfig({ retryTurns: -2 }).retryTurns).toBe(3)
})
for (const [n, v] of [['NaN', NaN], ['Infinity', Infinity], ['-Infinity', -Infinity], ['null', null], ['undefined', undefined]] as const) {
  test(`normalizeConfig: ${n} falls back (ref 1.5)`, () => {
    expect(normalizeConfig({ softThreshold: v, countdownSeconds: v }).softThreshold).toBe(200000)
    expect(normalizeConfig({ countdownSeconds: v }).countdownSeconds).toBe(20)
  })
}
test('normalizeConfig: countdownSeconds 0 accepted (ref 1.5)', () => {
  expect(normalizeConfig({ countdownSeconds: 0 }).countdownSeconds).toBe(0)
})
test('normalizeConfig: countdownSeconds negative falls back (ref 1.5)', () => {
  expect(normalizeConfig({ countdownSeconds: -1 }).countdownSeconds).toBe(20)
})
test('normalizeConfig: hard below soft becomes soft (ref 1.5)', () => {
  expect(normalizeConfig({ softThreshold: 200000, hardThreshold: 100000 })).toMatchObject({ softThreshold: 200000, hardThreshold: 200000 })
})
test('normalizeConfig: soft above default hard lifts hard (ref 1.5)', () => {
  expect(normalizeConfig({ softThreshold: 400000 }).hardThreshold).toBe(400000)
})
test('hard == soft: every ask at soft is forced (ref 1.5)', () => {
  const cfg = normalizeConfig({ softThreshold: 200000, hardThreshold: 100000 })
  const r = reduce(at('WATCH'), end(200000), cfg)
  expect(r.state.mode).toBe('forced')
  expect(reduce(at('WATCH'), end(199999), cfg).state.phase).toBe('WATCH') // below soft nothing happens
})
test('countdownSeconds 0: COUNTDOWN with 0s banner and 0 ms timer (ref 1.5)', () => {
  const cfg = { ...CFG, countdownSeconds: 0 }
  const r = reduce(at('WATCH'), end(150000), cfg)
  expect(r.state.phase).toBe('COUNTDOWN')
  expect(r.effects).toEqual([{ type: 'banner', text: '*** Auto-compaction in 0s ***' }, { type: 'startCountdown', ms: 0 }])
})
test('kinds helper: countdown effects order banner then startCountdown (ref 1.7.1)', () => {
  expect(kinds(run(150000).effects)).toEqual(['banner', 'startCountdown'])
})
