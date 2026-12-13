import { test, expect } from 'claude-code/testing'
import { reduce } from '../hooks/lib/reducer'
import type { State } from '../hooks/lib/reducer'
import { CFG, end, at, kinds } from './helpers'

// Expected values from build/0_xfer_photos/BEHAVIOR-AND-IMPLEMENTATION.md (ref), sections 1.6-1.9, 1.11, 1.16, 1.18, 2.4, 2.6, B.4, B.5.
const P = '/private/tmp/x/auto-compact/handoff.md'
const OLD = '/private/tmp/old/auto-compact/handoff.md'
const READY = `HANDOFF-READY: ${P} (12 lines)`
const BAD = '/private/tmp/x/handoff.md'                                   // parent is not auto-compact (ref 1.8)
const READY_BAD = `HANDOFF-READY: ${BAD} (12 lines)`
const COMPACTING_BANNER = { type: 'banner', text: '*** Auto-compacting: messages will queue ***' } // ref B.3
const CLEAR_BANNER = { type: 'banner', text: null }
const pathToast = (p: string) => ({ type: 'toast', text: `Handoff path rejected, not an auto-compact handoff file: ${p}` }) // ref B.4
const NO_MARKER_LOG = { type: 'log', text: 'auto-compact: no marker after 2 turn ends; treated as not-now' } // ref 1.7.3, B.5
// ref B.4's "no good snapshot" toast, reworded by docs/deviations.md entry 18 (the fallback now compacts only on a file written this run)
// docs/deviations.md entry 23: a PAUSED answer at 400000 tokens toasts the reminder for the 400000 step (CFG hard 300000)
const REMIND_400K = { type: 'toast', text: 'Auto-compact is paused, and the context (400000 tokens) is past 400000, 100000 over the hard threshold (300000). Run /auto-compact:pause to resume.' }
const NONE_TOAST = { type: 'toast', text: 'Forced handoff failed twice; not compacting: no handoff file is known for this session' }

const asking = (over: Partial<State> = {}) => at('ASKING', { mode: 'normal', tokensAtAsk: 200000, ...over })
const forced = (over: Partial<State> = {}) => asking({ mode: 'forced', tokensAtAsk: 320000, askAttempts: 1, focus: 'tests', ...over })
const verifying = (over: Partial<State> = {}) => at('COMPACTING', { mode: 'normal', compact: 'verifying', tokensAtAsk: 200000, runStartMs: 500, ...over })
const backoff = (over: Partial<State> = {}) => at('BACKOFF', { backoff: { sinceMs: 0, turns: 0 }, ...over })
// mtimeMs 1000 is after verifying()'s runStartMs 500: written during this run (docs/deviations.md entry 18)
const check = (ok: boolean, nowMs = 1000, path = P) => ({ type: 'handoff.check', path, ok, nowMs, mtimeMs: 1000 }) as const
const dropped = (reason = 'blocked by hook', nowMs = 7000) => ({ type: 'ask.dropped', reason, nowMs }) as const
const reAsk = (focus: string | undefined, tokens: number) => ({ type: 'submitAsk', mode: 'forced', focus, tokens, attempt: 2 }) // ref 1.9 item 1
// settle clears these (ref 2.6.9)
const cleared = { mode: null, askAttempts: 0, noMarkerTurns: 0, compact: 'idle', rejections: 0, tokensAtAsk: null, returnToPaused: false }

// ---------- COUNTDOWN (ref 1.7.2, 1.18) ----------
test('forced countdown.done: askAttempts 0 -> 1, attempt 1, focus carried (ref 1.7.2)', () => {
  const r = reduce(at('COUNTDOWN', { mode: 'forced', tokensAtAsk: 320000, focus: 'f', noMarkerTurns: 1 }), { type: 'countdown.done', nowMs: 0 }, CFG)
  expect(r.state).toMatchObject({ phase: 'ASKING', mode: 'forced', askAttempts: 1, noMarkerTurns: 0 })
  expect(r.effects).toEqual([COMPACTING_BANNER, { type: 'submitAsk', mode: 'forced', focus: 'f', tokens: 320000, attempt: 1 }])
})
test('forced countdown.done with askAttempts 1: becomes 2, attempt 2 (ref 1.7.2)', () => {
  const r = reduce(at('COUNTDOWN', { mode: 'forced', tokensAtAsk: 320000, askAttempts: 1 }), { type: 'countdown.done', nowMs: 0 }, CFG)
  expect(r.state.askAttempts).toBe(2)
  expect(r.effects[1]).toMatchObject({ type: 'submitAsk', attempt: 2 })
})
test('forced countdown.done with askAttempts 2: held at 2 (ref 1.7.2 min(+1, 2))', () => {
  const r = reduce(at('COUNTDOWN', { mode: 'forced', tokensAtAsk: 320000, askAttempts: 2 }), { type: 'countdown.done', nowMs: 0 }, CFG)
  expect(r.state.askAttempts).toBe(2)
})
test('normal countdown.done: askAttempts unchanged, noMarkerTurns reset (ref 1.7.2)', () => {
  const r = reduce(at('COUNTDOWN', { mode: 'normal', tokensAtAsk: 200000, noMarkerTurns: 1 }), { type: 'countdown.done', nowMs: 0 }, CFG)
  expect(r.state).toMatchObject({ phase: 'ASKING', askAttempts: 0, noMarkerTurns: 0 })
})
test('COUNTDOWN valid HANDOFF-READY: cancelTimers, banner(compacting), verifyHandoff (ref 1.7.4, 1.18)', () => {
  const r = reduce(at('COUNTDOWN', { mode: 'forced', tokensAtAsk: 320000 }), end(320000, { answer: READY }), CFG)
  expect(r.state).toMatchObject({ phase: 'COMPACTING', compact: 'verifying', mode: 'forced', rejections: 0, noMarkerTurns: 0, backoff: null })
  expect(r.effects).toEqual([{ type: 'cancelTimers' }, COMPACTING_BANNER, { type: 'verifyHandoff', path: P }])
})
for (const [name, answer, tokens] of [['plain reply', '', 200000], ['above hard', 'done', 400000], ['no token count', 'done', undefined], ['NOT-NOW', 'NOT-NOW: busy', 200000]] as const) {
  test(`COUNTDOWN other (${name}): nothing (ref 1.18, 1.6 steps 5-6)`, () => {
    const s = at('COUNTDOWN', { mode: 'normal', tokensAtAsk: 200000 })
    const r = reduce(s, end(tokens, { answer }), CFG)
    expect(r.state).toEqual(s); expect(r.effects).toEqual([])
  })
}
test('COUNTDOWN NOT-NOW still resets failures, though not acted on (ref 1.6 step 2, R12)', () => {
  const r = reduce(at('COUNTDOWN', { mode: 'normal', failures: 2 }), end(200000, { answer: 'NOT-NOW: busy' }), CFG)
  expect(r.state.phase).toBe('COUNTDOWN'); expect(r.state.failures).toBe(0); expect(r.effects).toEqual([])
})
// docs/deviations.md entry 4: bad path in COUNTDOWN backs off with the toast (overrides 1.18 "COUNTDOWN | other | nothing")
test('COUNTDOWN bad-path HANDOFF-READY: BACKOFF, cancelTimers, banner(null), path toast (docs/deviations.md entry 4; ref L582, 2.6.9)', () => {
  const r = reduce(at('COUNTDOWN', { mode: 'normal', tokensAtAsk: 200000 }), end(200000, { answer: READY_BAD, nowMs: 4000 }), CFG)
  expect(r.state).toMatchObject({ phase: 'BACKOFF', backoff: { sinceMs: 4000, turns: 0 }, ...cleared })
  expect(r.effects).toEqual([{ type: 'cancelTimers' }, CLEAR_BANNER, pathToast(BAD)])
})
test('forced COUNTDOWN bad path: BACKOFF with toast, not a failed attempt (docs/deviations.md entry 4; ref 2.6.3)', () => {
  const r = reduce(at('COUNTDOWN', { mode: 'forced', tokensAtAsk: 320000 }), end(320000, { answer: READY_BAD }), CFG)
  expect(r.state.phase).toBe('BACKOFF'); expect(kinds(r.effects)).not.toContain('submitAsk')
  expect(r.effects).toContainEqual(pathToast(BAD))
})

// ---------- ASKING (ref 1.7.3, 1.18) ----------
test('ASKING valid HANDOFF-READY: COMPACTING verifying, verifyHandoff only (banner already up) (ref 1.7.4, 1.18)', () => {
  const r = reduce(asking({ noMarkerTurns: 1, rejections: 2 }), end(200000, { answer: READY }), CFG)
  expect(r.state).toMatchObject({ phase: 'COMPACTING', compact: 'verifying', mode: 'normal', rejections: 0, noMarkerTurns: 0, backoff: null })
  expect(r.effects).toEqual([{ type: 'verifyHandoff', path: P }])
})
test('ASKING HANDOFF-READY keeps askAttempts, focus, tokensAtAsk, returnToPaused, guard, lastGoodHandoff (ref 2.6.3)', () => {
  const s = forced({ returnToPaused: true, guard: { baseline: 10 }, lastGoodHandoff: OLD })
  const r = reduce(s, end(320000, { answer: READY }), CFG)
  expect(r.state).toMatchObject({ phase: 'COMPACTING', mode: 'forced', askAttempts: 1, focus: 'tests', tokensAtAsk: 320000, returnToPaused: true, guard: { baseline: 10 }, lastGoodHandoff: OLD })
})
test('ASKING HANDOFF-READY resets failures (ref 1.6 step 2, R12)', () => {
  expect(reduce(asking({ failures: 2 }), end(200000, { answer: READY }), CFG).state.failures).toBe(0)
})
test('ASKING HANDOFF-READY with no token count still compacts (ref 1.6 step 1)', () => {
  expect(reduce(asking(), end(undefined, { answer: READY }), CFG).state.phase).toBe('COMPACTING')
})
test('ASKING reply after prose and with a NOT-NOW too: HANDOFF-READY wins (ref 1.7.3, 1.8)', () => {
  const r = reduce(asking(), end(200000, { answer: `I wrote it.\nNOT-NOW: busy\n${READY}` }), CFG)
  expect(r.state.phase).toBe('COMPACTING'); expect(kinds(r.effects)).not.toContain('toast')
})
test('ASKING normal NOT-NOW: settle(BACKOFF), banner(null), Not now toast (ref 1.6 step 5, 1.7.3, 1.18, B.4)', () => {
  const r = reduce(asking({ focus: 'f', noMarkerTurns: 1, failures: 2, lastGoodHandoff: OLD, askTurnId: 'a1' }), end(200000, { answer: 'NOT-NOW: mid-edit', nowMs: 5000 }), CFG)
  expect(r.state).toMatchObject({ phase: 'BACKOFF', backoff: { sinceMs: 5000, turns: 0 }, failures: 0, lastGoodHandoff: OLD, ...cleared })
  expect(r.state.focus).toBeUndefined()
  expect(r.effects).toEqual([CLEAR_BANNER, { type: 'toast', text: 'Not now: mid-edit' }])
})
test('ASKING normal NOT-NOW from a run begun in PAUSED returns to PAUSED (ref 2.6.9)', () => {
  const r = reduce(asking({ returnToPaused: true }), end(200000, { answer: 'NOT-NOW: busy' }), CFG)
  expect(r.state.phase).toBe('PAUSED'); expect(r.state.returnToPaused).toBe(false); expect(r.state.backoff).toBeNull()
})
test('ASKING normal no marker, 1st: stay, noMarkerTurns 1, no effects (ref 1.7.3, 1.18)', () => {
  const r = reduce(asking(), end(200000, { answer: 'Working on it.' }), CFG)
  expect(r.state).toMatchObject({ phase: 'ASKING', noMarkerTurns: 1 }); expect(r.effects).toEqual([])
})
test('ASKING no marker counts with no token count (ref 1.6 step 1)', () => {
  expect(reduce(asking(), end(undefined), CFG).state.noMarkerTurns).toBe(1)
})
test('ASKING normal no marker, 2nd: settle(BACKOFF) with log only, no toast (ref 1.7.3, 1.18, B.5)', () => {
  const r = reduce(asking({ noMarkerTurns: 1 }), end(200000, { nowMs: 9000 }), CFG)
  expect(r.state).toMatchObject({ phase: 'BACKOFF', backoff: { sinceMs: 9000, turns: 0 }, ...cleared })
  expect(r.effects).toEqual([CLEAR_BANNER, NO_MARKER_LOG])
})
test('ASKING no marker does not reset failures (ref 1.6 step 2)', () => {
  expect(reduce(asking({ failures: 2 }), end(200000), CFG).state.failures).toBe(2)
})
test('ASKING normal bad path: settle(BACKOFF), banner(null), path toast (ref 1.7.3, 1.18, B.4)', () => {
  const r = reduce(asking(), end(200000, { answer: READY_BAD, nowMs: 3000 }), CFG)
  expect(r.state).toMatchObject({ phase: 'BACKOFF', backoff: { sinceMs: 3000, turns: 0 }, ...cleared })
  expect(r.effects).toEqual([CLEAR_BANNER, pathToast(BAD)])
})
for (const bad of ['/private/tmp/x/auto-compact/handoff.prev1.md', '/private/tmp/x/auto-compact/../auto-compact/handoff.md', '/private/tmp/x/notauto-compact/handoff.md']) {
  test(`ASKING normal bad path ${bad}: BACKOFF with path toast (ref 1.8 isHandoffPath)`, () => {
    const r = reduce(asking(), end(200000, { answer: `HANDOFF-READY: ${bad} (3 lines)` }), CFG)
    expect(r.state.phase).toBe('BACKOFF'); expect(r.effects).toContainEqual(pathToast(bad))
  })
}
test('ASKING bad path resets failures: the marker was parsed (ref 1.6 step 2, R12)', () => {
  expect(reduce(asking({ failures: 2 }), end(200000, { answer: READY_BAD }), CFG).state.failures).toBe(0)
})

// ---------- ASKING forced and failed attempts (ref 1.9, 1.18) ----------
test('ASKING forced NOT-NOW: counted as no marker, stay (ref 1.6 step 5, 1.7.3, 1.18)', () => {
  const r = reduce(forced(), end(320000, { answer: 'NOT-NOW: busy' }), CFG)
  expect(r.state).toMatchObject({ phase: 'ASKING', noMarkerTurns: 1 }); expect(r.effects).toEqual([])
})
test('ASKING forced no marker, 1st: stay (ref 1.7.3, 1.18)', () => {
  const r = reduce(forced(), end(320000), CFG)
  expect(r.state).toMatchObject({ phase: 'ASKING', noMarkerTurns: 1 }); expect(r.effects).toEqual([])
})
test('ASKING forced no marker, 2nd: first failed attempt, re-ask attempt 2 (ref 1.9 item 1, 1.18)', () => {
  const r = reduce(forced({ noMarkerTurns: 1 }), end(320000), CFG)
  expect(r.state).toMatchObject({ phase: 'ASKING', mode: 'forced', askAttempts: 2, noMarkerTurns: 0, compact: 'idle', focus: 'tests', tokensAtAsk: 320000 })
  expect(r.effects).toEqual([reAsk('tests', 320000)])
})
test('ASKING forced NOT-NOW as 2nd marker-less turn: failed attempt (ref 1.7.3, 1.18)', () => {
  const r = reduce(forced({ noMarkerTurns: 1 }), end(320000, { answer: 'NOT-NOW: busy' }), CFG)
  expect(r.state.askAttempts).toBe(2); expect(r.effects).toEqual([reAsk('tests', 320000)])
})
test('ASKING forced bad path: first failed attempt, re-ask attempt 2, no path toast (ref 1.7.3, 1.9, 1.18)', () => {
  const r = reduce(forced(), end(320000, { answer: READY_BAD }), CFG)
  expect(r.state).toMatchObject({ phase: 'ASKING', askAttempts: 2, noMarkerTurns: 0, compact: 'idle' })
  expect(r.effects).toEqual([reAsk('tests', 320000)])
})
test('ASKING forced bad path, 2nd failure, no known path: settle(BACKOFF), none toast (ref 1.9 item 3, B.4)', () => {
  const r = reduce(forced({ askAttempts: 2 }), end(320000, { answer: READY_BAD, nowMs: 6000 }), CFG)
  expect(r.state).toMatchObject({ phase: 'BACKOFF', backoff: { sinceMs: 6000, turns: 0 }, ...cleared })
  expect(r.effects).toEqual([CLEAR_BANNER, NONE_TOAST])
})
test('ASKING forced no marker, 2nd failure, known handoff path: COMPACTING verifying, the path checked again (ref 1.9 item 2; docs/deviations.md entry 18)', () => {
  const r = reduce(forced({ askAttempts: 2, noMarkerTurns: 1, lastGoodHandoff: OLD, rejections: 2 }), end(320000), CFG)
  expect(r.state).toMatchObject({ phase: 'COMPACTING', compact: 'verifying', fallbackCheck: true, rejections: 0 })
  expect(r.effects).toEqual([{ type: 'verifyHandoff', path: OLD }])
})
test('forced chain: countdown.done, bad path, bad path again: BACKOFF with none toast (ref 1.7.2, 1.9)', () => {
  let s = at('COUNTDOWN', { mode: 'forced', tokensAtAsk: 320000 })
  s = reduce(s, { type: 'countdown.done', nowMs: 0 }, CFG).state
  const r1 = reduce(s, end(320000, { answer: READY_BAD }), CFG)
  expect(r1.effects).toEqual([reAsk(undefined, 320000)])
  const r2 = reduce(r1.state, end(320000, { answer: READY_BAD }), CFG)
  expect(r2.state.phase).toBe('BACKOFF'); expect(r2.effects).toContainEqual(NONE_TOAST)
})

// ---------- The file check (ref 1.7.4, 1.18) ----------
// docs/deviations.md entry 6: 'scheduled' is now a held step; 'calling' is set only by compact.called, not here.
test('handoff.check ok: scheduled, lastGoodHandoff, rememberHandoff then scheduleCompact(1000) (ref 1.7.4; docs/deviations.md entry 6)', () => {
  const r = reduce(verifying(), check(true), CFG)
  expect(r.state).toMatchObject({ phase: 'COMPACTING', compact: 'scheduled', lastGoodHandoff: P })
  expect(r.effects).toEqual([{ type: 'rememberHandoff', path: P }, { type: 'scheduleCompact', delayMs: 1000 }])
})
test('handoff.check not ok, normal: settle(BACKOFF), banner(null), missing toast (ref 1.7.4, B.4)', () => {
  const r = reduce(verifying({ lastGoodHandoff: OLD }), check(false, 8000), CFG)
  expect(r.state).toMatchObject({ phase: 'BACKOFF', backoff: { sinceMs: 8000, turns: 0 }, lastGoodHandoff: OLD, ...cleared })
  expect(r.effects).toEqual([CLEAR_BANNER, { type: 'toast', text: `Handoff file missing or empty: ${P}` }])
})
test('handoff.check not ok, forced, first failure: back to ASKING, re-ask attempt 2 (ref 1.7.4, 1.9 item 1)', () => {
  const r = reduce(verifying({ mode: 'forced', askAttempts: 1, tokensAtAsk: 320000, focus: 'f' }), check(false), CFG)
  expect(r.state).toMatchObject({ phase: 'ASKING', mode: 'forced', askAttempts: 2, noMarkerTurns: 0, compact: 'idle' })
  expect(r.effects).toEqual([reAsk('f', 320000)])
})
test('handoff.check not ok, forced, 2nd failure with a known path: the fallback checks it again (ref 1.9 item 2; docs/deviations.md entry 18)', () => {
  const r = reduce(verifying({ mode: 'forced', askAttempts: 2, tokensAtAsk: 320000, lastGoodHandoff: OLD }), check(false), CFG)
  expect(r.state).toMatchObject({ phase: 'COMPACTING', compact: 'verifying', fallbackCheck: true, lastGoodHandoff: OLD })
  expect(r.effects).toEqual([{ type: 'verifyHandoff', path: OLD }])
})
test('handoff.check not ok, forced, 2nd failure, no known path: BACKOFF, none toast (ref 1.9 item 3)', () => {
  const r = reduce(verifying({ mode: 'forced', askAttempts: 2, tokensAtAsk: 320000 }), check(false), CFG)
  expect(r.state.phase).toBe('BACKOFF'); expect(r.effects).toEqual([CLEAR_BANNER, NONE_TOAST])
})
test('handoff.check ignored outside COMPACTING/verifying (ref 1.18, 2.6.6)', () => {
  for (const s of [verifying({ compact: 'scheduled' }), verifying({ compact: 'rejected' }), at('WATCH'), asking(), backoff(), at('PAUSED'), at('COUNTDOWN', { mode: 'normal' })]) {
    for (const ok of [true, false]) {
      const r = reduce(s, check(ok), CFG)
      expect(r.state).toEqual(s); expect(r.effects).toEqual([])
    }
  }
})

// ---------- HANDOFF-READY, NOT-NOW and bad path from WATCH, BACKOFF, PAUSED, COMPACTING (ref 1.7.4, 1.18) ----------
test('WATCH valid HANDOFF-READY: COMPACTING mode normal, banner(compacting), verifyHandoff (ref 1.7.4, 1.18)', () => {
  const r = reduce(at('WATCH'), end(20000, { answer: READY }), CFG)
  expect(r.state).toMatchObject({ phase: 'COMPACTING', compact: 'verifying', mode: 'normal', rejections: 0, noMarkerTurns: 0, backoff: null })
  expect(r.effects).toEqual([COMPACTING_BANNER, { type: 'verifyHandoff', path: P }])
})
test('WATCH HANDOFF-READY honoured with the loop guard set and no token count (ref 1.6 step 1, 1.7.4)', () => {
  const r = reduce(at('WATCH', { guard: { baseline: null } }), end(undefined, { answer: READY }), CFG)
  expect(r.state.phase).toBe('COMPACTING')
})
test('WATCH bad-path HANDOFF-READY: BACKOFF, path toast only (ref 1.18, 2.6.3)', () => {
  const r = reduce(at('WATCH'), end(20000, { answer: READY_BAD, nowMs: 2000 }), CFG)
  expect(r.state).toMatchObject({ phase: 'BACKOFF', backoff: { sinceMs: 2000, turns: 0 } })
  expect(r.effects).toEqual([pathToast(BAD)])
})
test('WATCH NOT-NOW (stray late reply): BACKOFF, Not now toast only (ref 1.6 step 5, 1.18)', () => {
  const r = reduce(at('WATCH'), end(20000, { answer: 'NOT-NOW: late', nowMs: 2000 }), CFG)
  expect(r.state).toMatchObject({ phase: 'BACKOFF', backoff: { sinceMs: 2000, turns: 0 } })
  expect(r.effects).toEqual([{ type: 'toast', text: 'Not now: late' }])
})
test('BACKOFF valid HANDOFF-READY: COMPACTING, backoff cleared, banner then verify (ref 1.7.4, 1.18)', () => {
  const r = reduce(backoff({ backoff: { sinceMs: 0, turns: 2 } }), end(20000, { answer: READY }), CFG)
  expect(r.state).toMatchObject({ phase: 'COMPACTING', compact: 'verifying', mode: 'normal', backoff: null })
  expect(r.effects).toEqual([COMPACTING_BANNER, { type: 'verifyHandoff', path: P }])
})
test('BACKOFF NOT-NOW restarts the clock (ref 1.6 step 5)', () => {
  const r = reduce(backoff({ backoff: { sinceMs: 0, turns: 2 } }), end(200000, { answer: 'NOT-NOW: busy', nowMs: 60000 }), CFG)
  expect(r.state.backoff).toEqual({ sinceMs: 60000, turns: 0 })
  expect(r.effects).toEqual([{ type: 'toast', text: 'Not now: busy' }])
})
test('BACKOFF bad path: stays BACKOFF, clock restarted, path toast (ref 2.6.3)', () => {
  const r = reduce(backoff({ backoff: { sinceMs: 0, turns: 2 } }), end(200000, { answer: READY_BAD, nowMs: 60000 }), CFG)
  expect(r.state.backoff).toEqual({ sinceMs: 60000, turns: 0 }); expect(r.effects).toEqual([pathToast(BAD)])
})
test('PAUSED HANDOFF-READY ignored, failures not reset; only the paused reminder (ref 1.6 steps 2-3, 1.7.6; docs/deviations.md entry 23)', () => {
  const s = at('PAUSED', { failures: 3 })
  const r = reduce(s, end(400000, { answer: READY }), CFG)
  expect(r.state).toEqual({ ...s, pausedToastStep: 400000 }); expect(r.effects).toEqual([REMIND_400K])
})
test('COMPACTING verifying HANDOFF-READY: nothing (ref 1.6 step 4, 1.7.4)', () => {
  const s = verifying()
  const r = reduce(s, end(200000, { answer: `HANDOFF-READY: /private/tmp/y/auto-compact/handoff.md (3 lines)` }), CFG)
  expect(r.state).toEqual(s); expect(r.effects).toEqual([])
})

// ---------- BACKOFF by turns and by minutes, and the hard threshold (ref 1.7.5, 1.18) ----------
test('BACKOFF otherwise: count the turn, stay (ref 1.7.5 step 5, 1.18)', () => {
  const r = reduce(backoff(), end(200000, { nowMs: 1000 }), CFG)
  expect(r.state).toMatchObject({ phase: 'BACKOFF', backoff: { sinceMs: 0, turns: 1 } }); expect(r.effects).toEqual([])
})
test('BACKOFF counts turn ends below soft (ref 1.7.5 step 1)', () => {
  expect(reduce(backoff({ backoff: { sinceMs: 0, turns: 5 } }), end(1000), CFG).state.backoff).toEqual({ sinceMs: 0, turns: 6 })
})
test('BACKOFF no token count: count only, even when due (ref 1.7.5 step 2)', () => {
  const r = reduce(backoff({ backoff: { sinceMs: 0, turns: 5 } }), end(undefined, { nowMs: 999999 }), CFG)
  expect(r.state).toMatchObject({ phase: 'BACKOFF', backoff: { sinceMs: 0, turns: 6 } }); expect(r.effects).toEqual([])
})
test('BACKOFF by turns: turns 1 and 2 stay, turn 3 at soft starts a normal countdown (ref 1.7.5 step 4, 1.18)', () => {
  let s = backoff()
  for (const n of [1, 2]) { const r = reduce(s, end(150000), CFG); expect(r.state.backoff).toEqual({ sinceMs: 0, turns: n }); expect(r.effects).toEqual([]); s = r.state }
  const r = reduce(s, end(150000), CFG)
  expect(r.state).toMatchObject({ phase: 'COUNTDOWN', mode: 'normal', backoff: null, guard: null, tokensAtAsk: 150000 })
  expect(r.effects).toEqual([{ type: 'banner', text: '*** Auto-compaction in 5s ***' }, { type: 'startCountdown', ms: 5000 }])
})
test('BACKOFF turns due but below soft: stay (ref 1.7.5 step 4)', () => {
  const r = reduce(backoff({ backoff: { sinceMs: 0, turns: 2 } }), end(149999), CFG)
  expect(r.state).toMatchObject({ phase: 'BACKOFF', backoff: { sinceMs: 0, turns: 3 } }); expect(r.effects).toEqual([])
})
test('BACKOFF by minutes: 5 min - 1 ms stays, 5 min starts normal countdown (ref 1.7.5 step 4, 1.18)', () => {
  const s = backoff({ backoff: { sinceMs: 1000, turns: 0 } })
  expect(reduce(s, end(200000, { nowMs: 1000 + 300000 - 1 }), CFG).state.phase).toBe('BACKOFF')
  const r = reduce(s, end(200000, { nowMs: 1000 + 300000 }), CFG)
  expect(r.state).toMatchObject({ phase: 'COUNTDOWN', mode: 'normal', backoff: null })
})
test('BACKOFF retryMinutes from config (ref 1.5, 1.7.5)', () => {
  const r = reduce(backoff(), end(200000, { nowMs: 60000 }), { ...CFG, retryMinutes: 1 })
  expect(r.state.phase).toBe('COUNTDOWN')
})
test('BACKOFF at hard on the first turn end: forced countdown at once (ref 1.7.5 step 3, 1.18)', () => {
  const r = reduce(backoff(), end(300000, { nowMs: 1 }), CFG)
  expect(r.state).toMatchObject({ phase: 'COUNTDOWN', mode: 'forced', backoff: null, tokensAtAsk: 300000, askAttempts: 0 })
  expect(r.effects).toEqual([{ type: 'banner', text: '*** Auto-compaction in 5s ***' }, { type: 'startCountdown', ms: 5000 }])
})
test('BACKOFF hard-1 not due: stay (ref 1.7.5)', () => {
  expect(reduce(backoff(), end(299999), CFG).state.phase).toBe('BACKOFF')
})
test('BACKOFF due and at hard: forced, not normal (ref 1.7.5 step 3 before 4)', () => {
  expect(reduce(backoff({ backoff: { sinceMs: 0, turns: 2 } }), end(400000), CFG).state.mode).toBe('forced')
})
test('BACKOFF: the loop guard does not apply (ref 1.7.5)', () => {
  const r = reduce(backoff({ backoff: { sinceMs: 0, turns: 2 }, guard: { baseline: null } }), end(200000), CFG)
  expect(r.state).toMatchObject({ phase: 'COUNTDOWN', guard: null })
})
test('NOT-NOW then hard on the next turn end: forced countdown (ref 1.7.5 step 3)', () => {
  const b = reduce(asking(), end(200000, { answer: 'NOT-NOW: busy' }), CFG).state
  const r = reduce(b, end(310000, { nowMs: 1 }), CFG)
  expect(r.state).toMatchObject({ phase: 'COUNTDOWN', mode: 'forced' })
})

// ---------- Memory notices (ref 1.6 step 2, 1.11) ----------
const M1 = 'MEMORY-WRITTEN: /Users/x/.claude/memory/a.md: use tabs'
const M2 = 'MEMORY-WRITTEN: /Users/x/.claude/memory/b.md: rule: with colons'
const n1 = { file: '/Users/x/.claude/memory/a.md', rule: 'use tabs' }
const n2 = { file: '/Users/x/.claude/memory/b.md', rule: 'rule: with colons' }
test('memory lines: one memoryNotice each, then one memoryBand with the full list (ref 1.6 step 2, 1.11)', () => {
  const r = reduce(at('WATCH'), end(undefined, { answer: `${M1}\n${M2}` }), CFG)
  expect(r.state.memoryNotices).toEqual([n1, n2])
  expect(r.effects).toEqual([{ type: 'memoryNotice', ...n1 }, { type: 'memoryNotice', ...n2 }, { type: 'memoryBand', notices: [n1, n2] }])
})
test('memory notices append to those already showing (ref 1.11)', () => {
  const r = reduce(at('WATCH', { memoryNotices: [n1] }), end(undefined, { answer: M2 }), CFG)
  expect(r.state.memoryNotices).toEqual([n1, n2]); expect(r.effects).toContainEqual({ type: 'memoryBand', notices: [n1, n2] })
})
test('memory effects come after the phase effects: ASKING HANDOFF-READY (ref 1.6 step 2, 2.6.2)', () => {
  const r = reduce(asking(), end(200000, { answer: `${READY}\n${M1}` }), CFG)
  expect(r.effects).toEqual([{ type: 'verifyHandoff', path: P }, { type: 'memoryNotice', ...n1 }, { type: 'memoryBand', notices: [n1] }])
})
test('memory effects after a countdown start in WATCH (ref 1.6 step 2)', () => {
  expect(kinds(reduce(at('WATCH'), end(200000, { answer: M1 }), CFG).effects)).toEqual(['banner', 'startCountdown', 'memoryNotice', 'memoryBand'])
})
test('memory notices surface in PAUSED, after the paused reminder; nothing else changes (ref 1.6 step 3, 1.11; docs/deviations.md entry 23)', () => {
  const r = reduce(at('PAUSED', { failures: 2 }), end(400000, { answer: `${READY}\n${M1}` }), CFG)
  expect(r.state).toEqual(at('PAUSED', { failures: 2, memoryNotices: [n1], pausedToastStep: 400000 }))
  expect(r.effects).toEqual([REMIND_400K, { type: 'memoryNotice', ...n1 }, { type: 'memoryBand', notices: [n1] }])
})
test('memory notices surface in COMPACTING (ref 1.6 step 4)', () => {
  expect(kinds(reduce(verifying(), end(200000, { answer: M1 }), CFG).effects)).toEqual(['memoryNotice', 'memoryBand'])
})
test('memory-only reply in ASKING is no marker and keeps failures (ref 1.6 steps 2, 6)', () => {
  const r = reduce(asking({ failures: 1 }), end(200000, { answer: M1 }), CFG)
  expect(r.state).toMatchObject({ phase: 'ASKING', noMarkerTurns: 1, failures: 1 })
  expect(kinds(r.effects)).toEqual(['memoryNotice', 'memoryBand'])
})
test('no memory lines: no memoryBand effect (ref 1.6 step 2)', () => {
  expect(kinds(reduce(asking(), end(200000, { answer: READY }), CFG).effects)).not.toContain('memoryBand')
})
test('quoted or fenced memory lines are not notices (ref 1.8)', () => {
  const r = reduce(at('WATCH'), end(undefined, { answer: `> ${M1}\n\`\`\`\n${M2}\n\`\`\`` }), CFG)
  expect(r.state.memoryNotices).toEqual([]); expect(r.effects).toEqual([])
})

// ---------- Refused ask (ref 1.16, 1.18) ----------
const ASK_LOG = (r: string) => ({ type: 'log', text: `auto-compact: ask not sent: ${r}` })     // ref 1.16, B.5
const ASK_TOAST = (r: string) => ({ type: 'toast', text: `Auto-compact: ask not sent: ${r}` }) // ref 1.16, B.4
test('ask.dropped in ASKING, ask turn not started: settle(BACKOFF), log and first toast (ref 1.16, 1.18)', () => {
  const r = reduce(forced({ failures: 1, lastGoodHandoff: OLD }), dropped('blocked', 7000), CFG)
  expect(r.state).toMatchObject({ phase: 'BACKOFF', backoff: { sinceMs: 7000, turns: 0 }, failures: 1, dropNoticed: true, lastGoodHandoff: OLD, ...cleared })
  expect(r.effects[0]).toEqual(CLEAR_BANNER)
  expect(r.effects).toContainEqual(ASK_LOG('blocked')); expect(r.effects).toContainEqual(ASK_TOAST('blocked'))
  expect(kinds(r.effects)).not.toContain('submitAsk'); expect(kinds(r.effects)).not.toContain('scheduleCompact')
})
test('ask.dropped again with dropNoticed: log only, no toast (ref 1.16)', () => {
  const r = reduce(asking({ dropNoticed: true }), dropped('blocked'), CFG)
  expect(r.state.phase).toBe('BACKOFF')
  expect(r.effects).toContainEqual(ASK_LOG('blocked')); expect(kinds(r.effects)).not.toContain('toast')
})
test('ask.dropped from a run begun in PAUSED returns to PAUSED (ref 1.16)', () => {
  const r = reduce(asking({ returnToPaused: true }), dropped(), CFG)
  expect(r.state.phase).toBe('PAUSED'); expect(r.state.returnToPaused).toBe(false)
})
test('ask.dropped with the ask turn started is stale: ignored (ref 1.16, 1.18)', () => {
  const s = asking({ askTurnId: 'a1' }); const r = reduce(s, dropped(), CFG)
  expect(r.state).toEqual(s); expect(r.effects).toEqual([])
})
test('ask.dropped outside ASKING is ignored (ref 1.16, 1.18)', () => {
  for (const s of [at('WATCH'), at('COUNTDOWN', { mode: 'normal' }), verifying(), backoff(), at('PAUSED')]) {
    const r = reduce(s, dropped(), CFG)
    expect(r.state).toEqual(s); expect(r.effects).toEqual([])
  }
})
test('after a drop, the retry rules ask again: hard forces a countdown (ref 1.16)', () => {
  const b = reduce(asking(), dropped(), CFG).state
  expect(reduce(b, end(300000, { nowMs: 7001 }), CFG).state).toMatchObject({ phase: 'COUNTDOWN', mode: 'forced' })
})
test('the ask turn starting clears dropNoticed, so the next drop toasts again (ref 1.16, 1.18)', () => {
  const s = reduce(asking({ dropNoticed: true }), { type: 'turn.start', isMainAgent: true, turnId: 'a2', nowMs: 0, text: 'The auto-compact plugin sent a message:\n[auto-compact ask]\nContext is at 200000 tokens.' }, CFG).state
  expect(s.dropNoticed).toBe(false); expect(s.askTurnId).toBe('a2')
})
