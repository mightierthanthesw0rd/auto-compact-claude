import { test, expect } from 'claude-code/testing'
import { reduce } from '../hooks/lib/reducer'
import type { Effect, Event, State } from '../hooks/lib/reducer'
import { CFG, end, at, kinds } from './helpers'

// The final-review fix wave (docs/deviations.md entries 18 and 19; the author's rulings R1 and R2 of 2026-11-29):
// every handoff check, the forced fallback's included, needs a non-empty file written during this run
// (mtimeMs at or after runStartMs), and three forced runs in a row that end without a compaction pause.
const P = '/private/tmp/x/auto-compact/handoff.md'
const OLD = '/private/tmp/old/auto-compact/handoff.md'
const READY = `HANDOFF-READY: ${P} (12 lines)`
const START = 50_000 // the clock when the run's first ask went out
const CLEAR_BANNER = { type: 'banner', text: null }
const SCHEDULE = { type: 'scheduleCompact', delayMs: 1000 }
const toast = (text: string) => ({ type: 'toast', text })
const STALE = (p: string) => `handoff file not written during this run: ${p}`
const MISSING = (p: string) => `handoff file missing or empty: ${p}`
const NO_PATH = 'no handoff file is known for this session'
const FALLBACK_OK = (p: string) => toast(`Forced handoff failed twice; compacting with the handoff written during this run: ${p}`)
const FALLBACK_FAIL = (why: string) => toast(`Forced handoff failed twice; not compacting: ${why}`)
const PAUSED_TOAST = (why: string) =>
  toast(`Auto-compact paused: the forced handoff failed in 3 runs in a row (${why}). Run /auto-compact:pause to resume.`)
// settle clears these
const cleared = { mode: null, askAttempts: 0, noMarkerTurns: 0, compact: 'idle', rejections: 0, tokensAtAsk: null, returnToPaused: false, runStartMs: null, fallbackCheck: false, runHandoffPath: null }

const check = (ok: boolean, mtimeMs: number | undefined, path = P, nowMs = START + 9000): Event =>
  mtimeMs === undefined ? { type: 'handoff.check', path, ok, nowMs } : { type: 'handoff.check', path, ok, nowMs, mtimeMs }
const verifying = (over: Partial<State> = {}) =>
  at('COMPACTING', { mode: 'normal', compact: 'verifying', tokensAtAsk: 200000, runStartMs: START, ...over })
const forcedVerifying = (over: Partial<State> = {}) => verifying({ mode: 'forced', tokensAtAsk: 320000, askAttempts: 2, ...over })
const forced2 = (over: Partial<State> = {}) =>
  at('ASKING', { mode: 'forced', tokensAtAsk: 320000, askAttempts: 2, runStartMs: START, ...over })
const turnStart = (nowMs: number, isMainAgent = true): Event => ({ type: 'turn.start', isMainAgent, text: 'run the handoff skill', turnId: 't1', nowMs })
const done: Event = { type: 'compact.result', nowMs: START + 20000, result: { tokensBefore: 320000, tokensAfter: 20000 } }
const noAsk = (effects: Effect[]) => expect(kinds(effects).filter(k => k === 'submitAsk' || k === 'scheduleCompact')).toEqual([])

// ---------- The reference time ----------
test('countdown.done records runStartMs when it sends attempt 1 (R1)', () => {
  const r = reduce(at('COUNTDOWN', { mode: 'normal', tokensAtAsk: 200000 }), { type: 'countdown.done', nowMs: START }, CFG)
  expect(r.state).toMatchObject({ phase: 'ASKING', runStartMs: START })
})
test('/now records runStartMs (R1)', () => {
  expect(reduce(at('WATCH'), { type: 'command.now', nowMs: START, tokens: 100 }, CFG).state.runStartMs).toBe(START)
})
test('the forced re-ask keeps runStartMs: a file written during attempt 1 or 2 counts (R1)', () => {
  const s = at('ASKING', { mode: 'forced', tokensAtAsk: 320000, askAttempts: 1, noMarkerTurns: 1, runStartMs: START })
  const r = reduce(s, end(320000, { nowMs: START + 5000 }), CFG)
  expect(r.state).toMatchObject({ phase: 'ASKING', askAttempts: 2, runStartMs: START })
})
test('a main-agent turn start records turnStartMs; a subagent turn start does not (R1)', () => {
  expect(reduce(at('WATCH'), turnStart(7000), CFG).state.turnStartMs).toBe(7000)
  expect(reduce(at('WATCH', { turnStartMs: 3 }), turnStart(7000, false), CFG).state.turnStartMs).toBe(3)
})
test('settle clears runStartMs and fallbackCheck (R1)', () => {
  const r = reduce(forcedVerifying({ fallbackCheck: true, lastGoodHandoff: P }), check(false, undefined), CFG)
  expect(r.state).toMatchObject(cleared)
})

// ---------- The normal check ----------
test('fresh file passes: modified at the run start exactly (R1)', () => {
  const r = reduce(verifying(), check(true, START), CFG)
  expect(r.state).toMatchObject({ phase: 'COMPACTING', compact: 'scheduled', lastGoodHandoff: P })
  expect(r.effects).toEqual([{ type: 'rememberHandoff', path: P }, SCHEDULE])
})
test('stale file, normal mode: BACKOFF with the "not written during this run" toast (R1)', () => {
  const r = reduce(verifying({ lastGoodHandoff: OLD }), check(true, START - 1, P, 8000), CFG)
  expect(r.state).toMatchObject({ phase: 'BACKOFF', backoff: { sinceMs: 8000, turns: 0 }, lastGoodHandoff: OLD, ...cleared })
  expect(r.effects).toEqual([CLEAR_BANNER, toast(`Handoff file not written during this run: ${P}`)])
})
test('a stat with no mtimeMs fails the check (R1)', () => {
  const r = reduce(verifying(), check(true, undefined), CFG)
  expect(r.state.phase).toBe('BACKOFF')
  expect(r.effects).toContainEqual(toast(`Handoff file not written during this run: ${P}`))
})
test('missing or empty keeps its own toast, whatever the mtime (R1)', () => {
  const r = reduce(verifying(), check(false, START + 1), CFG)
  expect(r.effects).toEqual([CLEAR_BANNER, toast(`Handoff file missing or empty: ${P}`)])
})
test('stale file, forced attempt 1: re-ask attempt 2, runStartMs kept (R1)', () => {
  const r = reduce(forcedVerifying({ askAttempts: 1 }), check(true, START - 1), CFG)
  expect(r.state).toMatchObject({ phase: 'ASKING', askAttempts: 2, compact: 'idle', runStartMs: START })
  expect(r.effects).toEqual([{ type: 'submitAsk', mode: 'forced', tokens: 320000, attempt: 2 }])
})
test('stale file, forced attempt 2: the fallback re-checks the known handoff path (R1)', () => {
  const r = reduce(forcedVerifying({ lastGoodHandoff: OLD }), check(true, START - 1), CFG)
  expect(r.state).toMatchObject({ phase: 'COMPACTING', compact: 'verifying', fallbackCheck: true, rejections: 0, runStartMs: START })
  expect(r.effects).toEqual([{ type: 'verifyHandoff', path: OLD }])
})

// ---------- The forced fallback ----------
test('fallback from a 2nd marker-less turn: re-check, not a direct compaction (R1)', () => {
  const r = reduce(forced2({ noMarkerTurns: 1, lastGoodHandoff: P, rejections: 2, held: ['a'] }), end(320000), CFG)
  expect(r.state).toMatchObject({ phase: 'COMPACTING', compact: 'verifying', fallbackCheck: true, rejections: 0, noMarkerTurns: 0, held: ['a'] })
  expect(r.effects).toEqual([{ type: 'verifyHandoff', path: P }])
})
test('fallback re-check passes: toast, rememberHandoff, scheduleCompact; then compacts and resets the count (R1, R2)', () => {
  const r = reduce(forcedVerifying({ fallbackCheck: true, lastGoodHandoff: P, compactFailures: 2 }), check(true, START + 3000), CFG)
  expect(r.state).toMatchObject({ phase: 'COMPACTING', compact: 'scheduled', lastGoodHandoff: P })
  expect(r.effects).toEqual([FALLBACK_OK(P), { type: 'rememberHandoff', path: P }, SCHEDULE])
  const s = reduce(reduce(r.state, { type: 'compact.called' }, CFG).state, done, CFG).state
  expect(s).toMatchObject({ phase: 'WATCH', compactFailures: 0, ...cleared })
})
for (const [name, ok, mtime, why] of [['stale', true, START - 1, STALE(P)], ['missing or empty', false, undefined, MISSING(P)]] as const) {
  test(`fallback re-check fails (${name}): BACKOFF, no compaction, no third attempt, count +1 (R1, R2)`, () => {
    const r = reduce(forcedVerifying({ fallbackCheck: true, lastGoodHandoff: P, held: ['a'] }), check(ok, mtime, P, 9000), CFG)
    expect(r.state).toMatchObject({ phase: 'BACKOFF', backoff: { sinceMs: 9000, turns: 0 }, compactFailures: 1, held: [], ...cleared })
    expect(r.effects).toEqual([CLEAR_BANNER, FALLBACK_FAIL(why), { type: 'submitUser', text: 'a' }])
    noAsk(r.effects)
  })
}
test('fallback with no known path: BACKOFF, no compaction, count +1 (R1, R2)', () => {
  const r = reduce(forced2({ noMarkerTurns: 1 }), end(320000, { nowMs: 6000 }), CFG)
  expect(r.state).toMatchObject({ phase: 'BACKOFF', backoff: { sinceMs: 6000, turns: 0 }, compactFailures: 1, ...cleared })
  expect(r.effects).toEqual([CLEAR_BANNER, FALLBACK_FAIL(NO_PATH)])
})
test('a failed fallback never loops: a late duplicate check is ignored (R1)', () => {
  const s = reduce(forcedVerifying({ fallbackCheck: true, lastGoodHandoff: P }), check(true, START - 1), CFG).state
  const r = reduce(s, check(true, START - 1), CFG)
  expect(r.state).toEqual(s); expect(r.effects).toEqual([])
})
test('forced chain: stale on attempt 1, no marker on attempt 2, fallback finds the file written this run and compacts (R1)', () => {
  let s = reduce(at('COUNTDOWN', { mode: 'forced', tokensAtAsk: 320000, lastGoodHandoff: P }), { type: 'countdown.done', nowMs: START }, CFG).state
  s = reduce(s, end(320000, { answer: READY }), CFG).state
  const r1 = reduce(s, check(true, START - 60_000), CFG)
  expect(kinds(r1.effects)).toEqual(['submitAsk'])
  s = reduce(r1.state, end(320000), CFG).state
  const r2 = reduce(s, end(320000), CFG)
  expect(r2.effects).toEqual([{ type: 'verifyHandoff', path: P }])
  const r3 = reduce(r2.state, check(true, START + 40_000), CFG)
  expect(r3.effects).toContainEqual(SCHEDULE)
})
test('forced chain where the fallback fails: BACKOFF; the next turn end above hard starts a fresh run, not a third attempt (R1, M9)', () => {
  let s = reduce(forcedVerifying({ fallbackCheck: true, lastGoodHandoff: P }), check(true, START - 1), CFG).state
  expect(s).toMatchObject({ phase: 'BACKOFF', askAttempts: 0 })
  const r = reduce(s, end(400000), CFG)
  expect(r.state).toMatchObject({ phase: 'COUNTDOWN', mode: 'forced', askAttempts: 0 })
  s = reduce(r.state, { type: 'countdown.done', nowMs: START + 100_000 }, CFG).state
  expect(s).toMatchObject({ phase: 'ASKING', askAttempts: 1, runStartMs: START + 100_000 })
})

// ---------- Self-pause after three failed forced runs (R2) ----------
test('three failed forced runs in a row: PAUSED with a toast that says why and how to resume (R2)', () => {
  let s: State = at('WATCH')
  let last: Effect[] = []
  for (let run = 1; run <= 3; run++) {
    s = reduce(s, { type: 'command.now', nowMs: START * run, tokens: 400000 }, CFG).state
    for (let turn = 0; turn < 4; turn++) {
      const r = reduce(s, end(400000, { nowMs: START * run + turn }), CFG)
      s = r.state; last = r.effects
    }
    if (run < 3) expect(s).toMatchObject({ phase: 'BACKOFF', compactFailures: run })
  }
  expect(s).toMatchObject({ phase: 'PAUSED', compactFailures: 3, backoff: null, ...cleared })
  expect(last).toEqual([{ type: 'cancelTimers' }, CLEAR_BANNER, PAUSED_TOAST(NO_PATH)])
})
test('the third failed fallback re-check pauses, with the check\'s reason (R2)', () => {
  const r = reduce(forcedVerifying({ fallbackCheck: true, lastGoodHandoff: P, compactFailures: 2 }), check(true, START - 1), CFG)
  expect(r.state).toMatchObject({ phase: 'PAUSED', compactFailures: 3 })
  expect(r.effects).toContainEqual(PAUSED_TOAST(STALE(P)))
})
test('a failed forced run mixed with a run whose compaction was rejected 3 times: one counter (R2, decision 25)', () => {
  const r = reduce(forced2({ noMarkerTurns: 1, compactFailures: 2 }), end(320000), CFG)
  expect(r.state.phase).toBe('PAUSED')
})
test('a success resets the count: two failures, a compaction, then one more failure backs off (R2)', () => {
  let s = reduce(forced2({ noMarkerTurns: 1, compactFailures: 1 }), end(320000), CFG).state
  expect(s.compactFailures).toBe(2)
  s = reduce(at('COMPACTING', { mode: 'normal', compact: 'calling', compactFailures: s.compactFailures }), done, CFG).state
  expect(s.compactFailures).toBe(0)
  s = reduce({ ...s, ...forced2({ noMarkerTurns: 1 }), compactFailures: s.compactFailures }, end(320000), CFG).state
  expect(s).toMatchObject({ phase: 'BACKOFF', compactFailures: 1 })
})
test('a /now from the auto-pause that fails again: held at 3, back to PAUSED (R2)', () => {
  const r = reduce(forced2({ noMarkerTurns: 1, compactFailures: 3, returnToPaused: true }), end(320000), CFG)
  expect(r.state).toMatchObject({ phase: 'PAUSED', compactFailures: 3 })
})
test('a failed normal-mode check does not count toward the pause (R2)', () => {
  expect(reduce(verifying({ compactFailures: 2 }), check(true, START - 1), CFG).state).toMatchObject({ phase: 'BACKOFF', compactFailures: 2 })
})

// ---------- A handoff run by hand, from WATCH ----------
test('hand-run HANDOFF-READY from WATCH: the reference is that turn\'s start; a fresh file passes (R1)', () => {
  let s = reduce(at('WATCH'), turnStart(70_000), CFG).state
  s = reduce(s, end(20000, { answer: READY, nowMs: 80_000 }), CFG).state
  expect(s).toMatchObject({ phase: 'COMPACTING', compact: 'verifying', runStartMs: 70_000 })
  expect(reduce(s, check(true, 75_000), CFG).state.compact).toBe('scheduled')
})
test('hand-run HANDOFF-READY from WATCH with a stale file: BACKOFF, stale toast (R1)', () => {
  let s = reduce(at('WATCH'), turnStart(70_000), CFG).state
  s = reduce(s, end(20000, { answer: READY }), CFG).state
  const r = reduce(s, check(true, 69_999), CFG)
  expect(r.state.phase).toBe('BACKOFF')
  expect(r.effects).toContainEqual(toast(`Handoff file not written during this run: ${P}`))
})
test('hand-run HANDOFF-READY with no turn start seen (e.g. after a reload mid-turn): the check fails (R1)', () => {
  const s = reduce(at('WATCH'), end(20000, { answer: READY }), CFG).state
  expect(s.runStartMs).toBeNull()
  expect(reduce(s, check(true, 999_999), CFG).state.phase).toBe('BACKOFF')
})
test('hand-run HANDOFF-READY from BACKOFF also uses that turn\'s start (R1)', () => {
  let s = reduce(at('BACKOFF', { backoff: { sinceMs: 0, turns: 1 } }), turnStart(70_000), CFG).state
  s = reduce(s, end(20000, { answer: READY }), CFG).state
  expect(s).toMatchObject({ phase: 'COMPACTING', runStartMs: 70_000 })
})
test('HANDOFF-READY while ASKING keeps the ask\'s reference, not the turn start (R1)', () => {
  let s = at('ASKING', { mode: 'normal', tokensAtAsk: 200000, runStartMs: START })
  s = reduce(s, turnStart(START + 2000), CFG).state
  s = reduce(s, end(200000, { answer: READY }), CFG).state
  expect(s.runStartMs).toBe(START)
  expect(reduce(s, check(true, START + 1000), CFG).state.compact).toBe('scheduled')
})

// ---------- Follow-up ruling: the fallback also re-checks the path named in this run ----------
const firstForcedRun = (): State =>
  reduce(at('COUNTDOWN', { mode: 'forced', tokensAtAsk: 320000 }), { type: 'countdown.done', nowMs: START }, CFG).state
test('a valid HANDOFF-READY path is remembered for the run, even before its check (follow-up ruling)', () => {
  const s = reduce(firstForcedRun(), end(320000, { answer: READY }), CFG).state
  expect(s.runHandoffPath).toBe(P)
})
test('a bad HANDOFF-READY path is not remembered (follow-up ruling)', () => {
  const s = reduce(firstForcedRun(), end(320000, { answer: 'HANDOFF-READY: /private/tmp/x/handoff.md (3 lines)' }), CFG).state
  expect(s).toMatchObject({ phase: 'ASKING', askAttempts: 2, runHandoffPath: null })
})
test('first forced run: attempt 1 names a valid path whose file is missing, attempt 2 writes it with no marker: the fallback re-check passes and compacts (follow-up ruling)', () => {
  let s = reduce(firstForcedRun(), end(320000, { answer: READY }), CFG).state
  expect(s.lastGoodHandoff).toBeNull()
  const r1 = reduce(s, check(false, undefined), CFG)
  expect(kinds(r1.effects)).toEqual(['submitAsk'])
  expect(r1.state.runHandoffPath).toBe(P)
  s = reduce(r1.state, end(320000), CFG).state
  const r2 = reduce(s, end(320000), CFG)
  expect(r2.state).toMatchObject({ phase: 'COMPACTING', compact: 'verifying', fallbackCheck: true })
  expect(r2.effects).toEqual([{ type: 'verifyHandoff', path: P }])
  const r3 = reduce(r2.state, check(true, START + 40_000), CFG)
  expect(r3.state).toMatchObject({ phase: 'COMPACTING', compact: 'scheduled', lastGoodHandoff: P })
  expect(r3.effects).toEqual([FALLBACK_OK(P), { type: 'rememberHandoff', path: P }, SCHEDULE])
})
test('first forced run, same, but the file attempt 2 leaves is stale: BACKOFF, no compaction, no third attempt (follow-up ruling)', () => {
  let s = reduce(firstForcedRun(), end(320000, { answer: READY }), CFG).state
  s = reduce(s, check(false, undefined), CFG).state
  s = reduce(reduce(s, end(320000), CFG).state, end(320000), CFG).state
  const r = reduce(s, check(true, START - 1, P, 9000), CFG)
  expect(r.state).toMatchObject({ phase: 'BACKOFF', compactFailures: 1, ...cleared })
  expect(r.effects).toEqual([CLEAR_BANNER, FALLBACK_FAIL(STALE(P))])
  noAsk(r.effects)
})
test('the path named in this run is preferred over lastGoodHandoff (follow-up ruling)', () => {
  let s = reduce({ ...firstForcedRun(), lastGoodHandoff: OLD }, end(320000, { answer: READY }), CFG).state
  s = reduce(s, check(false, undefined), CFG).state
  const r = reduce(reduce(s, end(320000), CFG).state, end(320000), CFG)
  expect(r.effects).toEqual([{ type: 'verifyHandoff', path: P }])
})
test('the remembered path is cleared when the run ends (follow-up ruling)', () => {
  const s = reduce(firstForcedRun(), end(320000, { answer: READY }), CFG).state
  const r = reduce({ ...s, mode: 'normal' }, check(false, undefined), CFG)
  expect(r.state).toMatchObject({ phase: 'BACKOFF', runHandoffPath: null })
})
