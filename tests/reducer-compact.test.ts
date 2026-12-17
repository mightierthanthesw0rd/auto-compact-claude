import { test, expect } from 'claude-code/testing'
import { reduce, initialState } from '../hooks/lib/reducer'
import type { Event, State } from '../hooks/lib/reducer'
import { CFG, end, at, kinds } from './helpers'

// Expected values from build/0_xfer_photos/BEHAVIOR-AND-IMPLEMENTATION.md (ref), sections 1.6, 1.7.4, 1.9, 1.12-1.14, 1.18, 2.4, 2.6.9, B.4, B.6.
// Extended-hold rows cite docs/deviations.md entry 6 and take their values from design item 9.
const P = '/private/tmp/x/auto-compact/handoff.md'
const OLD = '/private/tmp/old/auto-compact/handoff.md'
const READY = `HANDOFF-READY: ${P} (12 lines)`
const COMPACTING_BANNER = { type: 'banner', text: '*** Auto-compacting: messages will queue ***' } // ref B.3
const CLEAR_BANNER = { type: 'banner', text: null }
const CANCEL = { type: 'cancelTimers' }
const SCHEDULE = { type: 'scheduleCompact', delayMs: 1000 }                 // ref 1.5 COMPACT_DELAY_MS
const toast = (text: string) => ({ type: 'toast', text })
const reply = (text: string) => ({ type: 'reply', text })
const USER = (text: string) => ({ type: 'submitUser', text })                 // ref 1.10 Release, 2.6.10
// ref B.6
const ALREADY = reply('Auto-compact is already running.')
const STARTED = reply('Auto-compact started (forced).')
const STARTED_PAUSED = reply('Auto-compact started (forced); it stays paused afterwards.')
const RUNNING_PAUSED = reply('Auto-compact is running a requested compaction and stays paused afterwards.')
const PAUSED_REPLY = reply('Auto-compact paused')
const RESUMED = reply('Auto-compact resumed')

const done = (tokensBefore?: number, tokensAfter?: number, nowMs = 10000): Event => {
  const result: { tokensBefore?: number; tokensAfter?: number } = {}
  if (tokensBefore !== undefined) result.tokensBefore = tokensBefore
  if (tokensAfter !== undefined) result.tokensAfter = tokensAfter
  return { type: 'compact.result', nowMs, result }
}
const skip = (reason = 'hook said no', nowMs = 10000): Event => ({ type: 'compact.result', nowMs, result: { skip: reason } })
const rejected = (message = 'turn running', nowMs = 10000): Event => ({ type: 'compact.result', nowMs, result: { rejected: true, message } })
const now = (over: { focus?: string; tokens?: number; nowMs?: number } = {}): Event => ({ type: 'command.now', nowMs: 0, ...over })
const PAUSE: Event = { type: 'command.pause' }
const CALLED: Event = { type: 'compact.called' }
const RESET: Event = { type: 'reset' }
const err = (message = 'boom'): Event => ({ type: 'handler.error', message })
// docs/deviations.md entry 23: the reminder a PAUSED answer toasts (CFG soft 150000, hard 300000)
const REMIND_SOFT = (t: number) => toast(`Auto-compact is paused, and the context (${t} tokens) is past the soft threshold (150000). Run /auto-compact:pause to resume.`)
const REMIND_400K = toast('Auto-compact is paused, and the context (400000 tokens) is past 400000, 100000 over the hard threshold (300000). Run /auto-compact:pause to resume.')
// docs/deviations.md entry 24: a main-agent turn ends without an answer while the compaction is rejected
const TURN_ENDED = (reason: string) => toast(`Auto-compact: not compacting; a turn ended (${reason}) before the compaction could run`)

const compacting = (step: State['compact'], over: Partial<State> = {}) =>
  at('COMPACTING', { mode: 'normal', compact: step, tokensAtAsk: 200000, lastGoodHandoff: P, ...over })
const scheduled = (over: Partial<State> = {}) => compacting('scheduled', over)
const asking = (over: Partial<State> = {}) => at('ASKING', { mode: 'normal', tokensAtAsk: 200000, ...over })
const forced = (over: Partial<State> = {}) => asking({ mode: 'forced', tokensAtAsk: 320000, askAttempts: 1, ...over })
const backoff = (over: Partial<State> = {}) => at('BACKOFF', { backoff: { sinceMs: 0, turns: 1 }, ...over })
// settle clears these (ref 2.6.9)
const cleared = { mode: null, askAttempts: 0, noMarkerTurns: 0, compact: 'idle', rejections: 0, tokensAtAsk: null, returnToPaused: false }

// ---------- compact.result: success (ref 1.7.4 Outcomes, 1.13, 2.6.9, B.4) ----------
test('success: settle(WATCH), counters 0, guard armed, banner(null) then done toast (ref 1.7.4, 2.6.9, B.4)', () => {
  const r = reduce(scheduled({ failures: 2, compactFailures: 2, rejections: 1, focus: 'f' }), done(61200, 9800), CFG)
  expect(r.state).toMatchObject({ phase: 'WATCH', failures: 0, compactFailures: 0, guard: { baseline: null }, backoff: null, lastGoodHandoff: P, ...cleared })
  expect(r.state.focus).toBeUndefined()
  expect(r.effects).toEqual([CLEAR_BANNER, toast('Auto-compacted 61200 -> 9800')])
})
test('success with a missing count prints ? (ref 1.7.4, B.4)', () => {
  expect(reduce(scheduled(), done(undefined, 9800), CFG).effects).toContainEqual(toast('Auto-compacted ? -> 9800'))
  expect(reduce(scheduled(), done(61200, undefined), CFG).effects).toContainEqual(toast('Auto-compacted 61200 -> ?'))
  expect(reduce(scheduled(), done(), CFG).effects).toContainEqual(toast('Auto-compacted ? -> ?'))
})
test('success in a run begun from PAUSED: settle goes to PAUSED, counters 0 (ref 1.12 returnToPaused, 1.7.4, 2.6.9)', () => {
  const r = reduce(scheduled({ returnToPaused: true, failures: 2, compactFailures: 3 }), done(61200, 9800), CFG)
  expect(r.state).toMatchObject({ phase: 'PAUSED', failures: 0, compactFailures: 0, ...cleared })
  expect(r.effects).toContainEqual(toast('Auto-compacted 61200 -> 9800'))
})

// ---------- compact.result: skip (ref 1.7.4 Outcomes, 1.13, B.4) ----------
test('skip: settle(BACKOFF) clock at nowMs, guard not armed, counters kept, skip toast (ref 1.7.4, 1.13, B.4)', () => {
  const r = reduce(scheduled({ failures: 1, compactFailures: 2, rejections: 1 }), skip('hook said no', 12345), CFG)
  expect(r.state).toMatchObject({ phase: 'BACKOFF', backoff: { sinceMs: 12345, turns: 0 }, guard: null, failures: 1, compactFailures: 2, lastGoodHandoff: P, ...cleared })
  expect(r.effects).toEqual([CLEAR_BANNER, toast('Auto-compact skipped: hook said no')])
})
test('skip in a run begun from PAUSED: PAUSED, no backoff clock (ref 1.12 returnToPaused, 2.6.9)', () => {
  const r = reduce(scheduled({ returnToPaused: true }), skip(), CFG)
  expect(r.state).toMatchObject({ phase: 'PAUSED', backoff: null, ...cleared })
})

// ---------- compact.result: rejected 1, 2 and the turn-end retry (ref 1.6 step 3a, 1.7.4, 1.18) ----------
test('rejected 1: rejections 1, compact rejected, stays COMPACTING, no effects (ref 1.7.4)', () => {
  const r = reduce(scheduled(), rejected(), CFG)
  expect(r.state).toEqual(scheduled({ compact: 'rejected', rejections: 1 }))
  expect(r.effects).toEqual([])
})
test('rejected 2: rejections 2, no effects (ref 1.7.4)', () => {
  const r = reduce(scheduled({ rejections: 1 }), rejected(), CFG)
  expect(r.state).toEqual(scheduled({ compact: 'rejected', rejections: 2 }))
  expect(r.effects).toEqual([])
})
for (const [name, answer, tokens] of [['plain', '', 200000], ['no token count', 'done', undefined], ['NOT-NOW', 'NOT-NOW: busy', 200000], ['HANDOFF-READY', READY, 200000]] as const) {
  test(`COMPACTING rejected, turn end (${name}): compact scheduled, scheduleCompact(1000) (ref 1.6 step 3a, 1.18)`, () => {
    const r = reduce(compacting('rejected', { rejections: 1 }), end(tokens, { answer }), CFG)
    expect(r.state).toMatchObject({ phase: 'COMPACTING', compact: 'scheduled', rejections: 1 })
    expect(r.effects).toEqual([SCHEDULE])
  })
}
test('COMPACTING rejected, turn end with a memory line: reschedule, then the memory effects (ref 1.6 steps 2, 3a)', () => {
  const r = reduce(compacting('rejected', { rejections: 1 }), end(200000, { answer: 'MEMORY-WRITTEN: /m/a.md: tabs' }), CFG)
  expect(kinds(r.effects)).toEqual(['scheduleCompact', 'memoryNotice', 'memoryBand'])
})
test('COMPACTING rejected, aborted main-agent turn end: settles to BACKOFF, banner cleared, the turn-ended toast (docs/deviations.md entry 24)', () => {
  const s = compacting('rejected', { rejections: 1 })
  const r = reduce(s, end(200000, { reason: 'aborted' }), CFG)
  expect(r.state).toMatchObject({ phase: 'BACKOFF', backoff: { sinceMs: 0, turns: 0 }, lastGoodHandoff: P, ...cleared })
  expect(r.effects).toEqual([CLEAR_BANNER, TURN_ENDED('aborted')])
})
test('COMPACTING rejected, subagent turn end: no change, no effects (ref 1.6 step 1, 1.7.4 "next main-agent answer turn end")', () => {
  const s = compacting('rejected', { rejections: 1 })
  const r = reduce(s, end(200000, { isMainAgent: false }), CFG)
  expect(r.state).toEqual(s); expect(r.effects).toEqual([])
})

// ---------- Non-answer main-agent turn ends while the compaction is rejected (docs/deviations.md entry 24) ----------
for (const reason of ['refusal', 'error'] as const) {
  test(`COMPACTING rejected, ${reason} main-agent turn end: settles to BACKOFF with its reason in the toast (docs/deviations.md entry 24)`, () => {
    const r = reduce(compacting('rejected', { rejections: 1 }), end(200000, { reason }), CFG)
    expect(r.state).toMatchObject({ phase: 'BACKOFF', ...cleared })
    expect(r.effects).toEqual([CLEAR_BANNER, TURN_ENDED(reason)])
  })
}
test('COMPACTING rejected, non-answer turn end in a run begun from PAUSED: settles back to PAUSED (docs/deviations.md entry 24; ref 1.12)', () => {
  const r = reduce(compacting('rejected', { rejections: 1, returnToPaused: true }), end(200000, { reason: 'aborted' }), CFG)
  expect(r.state).toMatchObject({ phase: 'PAUSED', backoff: null, ...cleared })
  expect(r.effects).toEqual([CLEAR_BANNER, TURN_ENDED('aborted')])
})
test('COMPACTING rejected, non-answer turn end in forced mode: BACKOFF; the next turn end at or above hard starts a new forced countdown (docs/deviations.md entry 24)', () => {
  const s = reduce(compacting('rejected', { rejections: 1, mode: 'forced', tokensAtAsk: 320000 }), end(200000, { reason: 'error' }), CFG)
  expect(s.state).toMatchObject({ phase: 'BACKOFF', ...cleared })
  expect(s.effects).toEqual([CLEAR_BANNER, TURN_ENDED('error')])
  const r = reduce(s.state, end(300000), CFG)   // CFG hardThreshold: 300000
  expect(r.state).toMatchObject({ phase: 'COUNTDOWN', mode: 'forced', tokensAtAsk: 300000 })
  expect(r.effects).toEqual([{ type: 'banner', text: '*** Auto-compaction in 5s ***' }, { type: 'startCountdown', ms: 5000 }])
})
test('COMPACTING rejected, non-answer turn end: compactFailures and failures unchanged (docs/deviations.md entry 24)', () => {
  const r = reduce(compacting('rejected', { rejections: 1, failures: 2, compactFailures: 1 }), end(200000, { reason: 'aborted' }), CFG)
  expect(r.state).toMatchObject({ phase: 'BACKOFF', failures: 2, compactFailures: 1 })
})
test('COMPACTING scheduled or calling, non-answer turn end: no change, no effects (docs/deviations.md entry 24)', () => {
  for (const s of [scheduled(), compacting('calling')]) {
    for (const e of [end(200000, { reason: 'aborted' }), end(200000, { reason: 'refusal' }), end(200000, { reason: 'error' })]) {
      const r = reduce(s, e, CFG)
      expect(r.state).toEqual(s); expect(r.effects).toEqual([])
    }
  }
})
test('COMPACTING rejected, answer turn end still reschedules (step 3a unchanged, docs/deviations.md entry 24)', () => {
  const r = reduce(compacting('rejected', { rejections: 1 }), end(200000), CFG)
  expect(r.state).toMatchObject({ phase: 'COMPACTING', compact: 'scheduled', rejections: 1 })
  expect(r.effects).toEqual([SCHEDULE])
})
test('COMPACTING rejected, non-answer turn end with held prompts and a pending wake: the replay goes first, then the wake (docs/deviations.md entries 22, 24)', () => {
  for (const reason of ['error', 'refusal'] as const) {
    const r = reduce(compacting('rejected', { rejections: 1, held: ['a'], wake: true }), end(200000, { reason }), CFG)
    expect(r.state).toMatchObject({ phase: 'BACKOFF', held: [], wake: false })
    expect(r.effects).toEqual([CLEAR_BANNER, TURN_ENDED(reason), USER('a'), { type: 'submitWake', id: 1, missed: [] }])
  }
})
test('COMPACTING rejected, Stop (aborted) with held prompts: the held go back in the prompt box — no step-0 toast, no replay — and a due wake follows (docs/deviations.md entries 22, 24)', () => {
  for (const held of [['a'], ['a', 'b']] as const) {
    const r = reduce(compacting('rejected', { rejections: 1, held: [...held], wake: true }), end(200000, { reason: 'aborted' }), CFG)
    expect(r.state).toMatchObject({ phase: 'BACKOFF', held: [], wake: false })
    expect(r.effects).toEqual([CLEAR_BANNER, { type: 'restoreHeld', text: held.join('\n\n') }, { type: 'submitWake', id: 1, missed: [] }])
  }
})
test('COMPACTING rejected, Stop (aborted) with a refused, held wake: the run settles, the held go back in the prompt box, and no wake (docs/deviations.md entries 22, 24)', () => {
  const s = compacting('rejected', { rejections: 1, held: ['a'], wake: true, wakeRetry: true, wakeHold: true })
  const r = reduce(s, end(200000, { reason: 'aborted' }), CFG)
  expect(r.state).toMatchObject({ phase: 'BACKOFF', held: [], wake: true, wakeRetry: true, wakeHold: true })
  expect(r.effects).toEqual([CLEAR_BANNER, { type: 'restoreHeld', text: 'a' }])
})
test('rejected, retry, rejected again: rejections climb across the retry (ref 1.6 step 3a, 1.7.4)', () => {
  let s = reduce(scheduled(), rejected(), CFG).state
  s = reduce(s, end(200000), CFG).state
  expect(s).toMatchObject({ compact: 'scheduled', rejections: 1 })
  s = reduce(s, rejected(), CFG).state
  expect(s).toMatchObject({ compact: 'rejected', rejections: 2 })
})

// ---------- compact.result: the third rejection (ref 1.13, B.4) ----------
test('rejected 3, compactFailures 0: handler error, WATCH, compactFailures 1, failures 1, error toast (ref 1.13, B.4)', () => {
  const r = reduce(scheduled({ rejections: 2 }), rejected('turn running'), CFG)
  expect(r.state).toMatchObject({ phase: 'WATCH', compactFailures: 1, failures: 1, backoff: null, lastGoodHandoff: P, ...cleared })
  expect(r.effects).toEqual([CANCEL, CLEAR_BANNER, toast('Auto-compact error: compaction failed 3 times: turn running')])
})
test('rejected 3 in a run begun from PAUSED: ends in PAUSED (ref 1.13 "PAUSED if returnToPaused")', () => {
  const r = reduce(scheduled({ rejections: 2, returnToPaused: true }), rejected(), CFG)
  expect(r.state).toMatchObject({ phase: 'PAUSED', compactFailures: 1, failures: 1, ...cleared })
})
test('rejected 3 with failures 2: failures reach 3, auto-pause with the errors toast (ref 1.13)', () => {
  const r = reduce(scheduled({ rejections: 2, failures: 2 }), rejected('turn running'), CFG)
  expect(r.state).toMatchObject({ phase: 'PAUSED', failures: 3, compactFailures: 1, ...cleared })
  expect(r.effects).toContainEqual(toast('Auto-compact paused after 3 consecutive errors: compaction failed 3 times: turn running'))
})
test('rejected 3 with compactFailures 2: reaches 3, PAUSED, cleared UI, compaction toast, failures +1 (ref 1.13, B.4)', () => {
  const r = reduce(scheduled({ rejections: 2, compactFailures: 2, failures: 0 }), rejected('turn running'), CFG)
  expect(r.state).toMatchObject({ phase: 'PAUSED', compactFailures: 3, failures: 1, backoff: null, ...cleared })
  expect(r.effects).toEqual([CANCEL, CLEAR_BANNER, toast('Auto-compact paused: compaction failed in 3 runs in a row: turn running')])
})
test('rejected 3 with compactFailures already 3 (a /now from the auto-pause): held at 3, PAUSED again (ref 1.13 min(n+1, 3))', () => {
  const r = reduce(scheduled({ rejections: 2, compactFailures: 3, returnToPaused: true }), rejected('turn running'), CFG)
  expect(r.state).toMatchObject({ phase: 'PAUSED', compactFailures: 3 })
  expect(r.effects).toContainEqual(toast('Auto-compact paused: compaction failed in 3 runs in a row: turn running'))
})
test('three runs whose compaction is rejected 3 times: HANDOFF-READY resets failures, not compactFailures; 3rd run pauses (ref 1.13, decision 25)', () => {
  let s = at('WATCH')
  for (const run of [1, 2, 3]) {
    // A handoff run by hand: its turn start is the reference for the file check (docs/deviations.md entry 18).
    s = reduce(s, { type: 'turn.start', isMainAgent: true, text: 'run the handoff skill', turnId: `t${run}`, nowMs: run }, CFG).state
    s = reduce(s, end(200000, { answer: READY }), CFG).state
    expect(s.failures).toBe(0); expect(s.compactFailures).toBe(run - 1)
    s = reduce(s, { type: 'handoff.check', path: P, ok: true, nowMs: run, mtimeMs: run }, CFG).state
    s = reduce(s, rejected(), CFG).state
    s = reduce(s, end(200000), CFG).state
    s = reduce(s, rejected(), CFG).state
    s = reduce(s, end(200000), CFG).state
    const r = reduce(s, rejected('x'), CFG); s = r.state
    if (run < 3) { expect(s).toMatchObject({ phase: 'WATCH', compactFailures: run, failures: 1 }) }
    else { expect(s).toMatchObject({ phase: 'PAUSED', compactFailures: 3 }); expect(r.effects).toContainEqual(toast('Auto-compact paused: compaction failed in 3 runs in a row: x')) }
  }
})

// ---------- compact.result in PAUSED and in other phases (ref 1.7.4 Outcomes, 1.18) ----------
test('PAUSED: success toasts only, state unchanged (ref 1.7.4)', () => {
  const s = at('PAUSED', { failures: 2, compactFailures: 2 })
  const r = reduce(s, done(61200, 9800), CFG)
  expect(r.state).toEqual(s); expect(r.effects).toEqual([toast('Auto-compacted 61200 -> 9800')])
})
test('PAUSED: skip toasts only, state unchanged (ref 1.7.4)', () => {
  const s = at('PAUSED', { failures: 2 })
  const r = reduce(s, skip('hook said no'), CFG)
  expect(r.state).toEqual(s); expect(r.effects).toEqual([toast('Auto-compact skipped: hook said no')])
})
test('PAUSED: rejection ignored (ref 1.7.4)', () => {
  const s = at('PAUSED', { rejections: 2 })
  const r = reduce(s, rejected(), CFG)
  expect(r.state).toEqual(s); expect(r.effects).toEqual([])
})
test('pause during a scheduled compaction, then its success: toast only, stays PAUSED (ref 1.12, 1.7.4)', () => {
  const p = reduce(scheduled(), PAUSE, CFG).state
  const r = reduce(p, done(61200, 9800), CFG)
  expect(r.state).toEqual(p); expect(r.effects).toEqual([toast('Auto-compacted 61200 -> 9800')])
})
test('compact.result in WATCH, COUNTDOWN, ASKING, BACKOFF: ignored (ref 1.7.4, 1.18)', () => {
  for (const s of [at('WATCH'), at('COUNTDOWN', { mode: 'normal' }), asking(), backoff()]) {
    for (const e of [done(61200, 9800), skip(), rejected()]) {
      const r = reduce(s, e, CFG)
      expect(r.state).toEqual(s); expect(r.effects).toEqual([])
    }
  }
})

// ---------- Extended hold: compact.called and the calling step (docs/deviations.md entry 6; design item 9) ----------
test('compact.called: scheduled -> calling, no effects (docs/deviations.md entry 6; design item 9)', () => {
  const r = reduce(scheduled(), CALLED, CFG)
  expect(r.state).toEqual(scheduled({ compact: 'calling' })); expect(r.effects).toEqual([])
})
test('compact.called changes nothing in verifying, rejected, calling, idle or another phase (docs/deviations.md entry 6; design item 9)', () => {
  for (const s of [compacting('verifying'), compacting('rejected', { rejections: 1 }), compacting('calling'), compacting('idle'), at('WATCH'), asking(), backoff(), at('PAUSED'), at('COUNTDOWN', { mode: 'normal' })]) {
    const r = reduce(s, CALLED, CFG)
    expect(r.state).toEqual(s); expect(r.effects).toEqual([])
  }
})
test('rejected result in calling: compact rejected, rejections 1 (docs/deviations.md entry 6; design item 9)', () => {
  const r = reduce(compacting('calling'), rejected(), CFG)
  expect(r.state).toEqual(compacting('rejected', { rejections: 1 })); expect(r.effects).toEqual([])
})
test('success result in calling: handled as before, WATCH (docs/deviations.md entry 6; design item 9)', () => {
  expect(reduce(compacting('calling'), done(5, 2), CFG).state.phase).toBe('WATCH')
})

// ---------- COMPACTING other and PAUSED turn ends (ref 1.6 steps 3-4, 1.18) ----------
for (const step of ['verifying', 'scheduled', 'calling'] as const) {
  for (const [name, answer, tokens] of [['plain', '', 200000], ['above hard', 'done', 400000], ['no token count', 'done', undefined], ['NOT-NOW', 'NOT-NOW: busy', 200000], ['HANDOFF-READY', READY, 200000]] as const) {
    test(`COMPACTING ${step}, turn end (${name}): nothing (ref 1.6 step 4, 1.18${step === 'calling' ? '; docs/deviations.md entry 6' : ''})`, () => {
      const s = compacting(step)
      const r = reduce(s, end(tokens, { answer }), CFG)
      expect(r.state).toEqual(s); expect(r.effects).toEqual([])
    })
  }
}
test('COMPACTING scheduled, memory line: memory notices only (ref 1.6 step 4, 1.18)', () => {
  const r = reduce(scheduled(), end(200000, { answer: 'MEMORY-WRITTEN: /m/a.md: tabs' }), CFG)
  expect(r.state).toEqual(scheduled({ memoryNotices: [{ file: '/m/a.md', rule: 'tabs' }] }))
  expect(kinds(r.effects)).toEqual(['memoryNotice', 'memoryBand'])
})
for (const [name, answer, tokens] of [['above hard', 'done', 400000], ['soft, no marker', '', 200000], ['no token count', '', undefined], ['NOT-NOW', 'NOT-NOW: busy', 200000], ['bad path', 'HANDOFF-READY: /private/tmp/x/handoff.md (3 lines)', 200000]] as const) {
  test(`PAUSED turn end (${name}): only the paused reminder, failures kept (ref 1.6 steps 2-3, 1.7.6, 1.18; docs/deviations.md entry 23)`, () => {
    const s = at('PAUSED', { failures: 2, compactFailures: 1 })
    const r = reduce(s, end(tokens, { answer }), CFG)
    const [step, effects] = tokens === undefined ? [0, []] : tokens === 400000 ? [400000, [REMIND_400K]] : [150000, [REMIND_SOFT(tokens)]]
    expect(r.state).toEqual({ ...s, pausedToastStep: step }); expect(r.effects).toEqual(effects)
  })
}

// ---------- Forced fallback (ref 1.9); the single-step rows are in reducer-ask.test.ts ----------
// ref B.4's "no good snapshot" toast, reworded by docs/deviations.md entry 18
const NONE_TOAST = toast('Forced handoff failed twice; not compacting: no handoff file is known for this session')
test('forced fallback, no known path, run begun from PAUSED: PAUSED, none toast (ref 1.9 item 3, 1.12)', () => {
  const r = reduce(forced({ askAttempts: 2, noMarkerTurns: 1, returnToPaused: true }), end(320000), CFG)
  expect(r.state).toMatchObject({ phase: 'PAUSED', backoff: null, ...cleared })
  expect(r.effects).toContainEqual(NONE_TOAST)
})
test('forced fallback, re-check passes, then success: WATCH, guard armed, path kept (ref 1.9 items 2, 1.7.4; docs/deviations.md entry 18)', () => {
  let s = reduce(forced({ askAttempts: 2, noMarkerTurns: 1, lastGoodHandoff: OLD, runStartMs: 100 }), end(320000), CFG).state
  s = reduce(s, { type: 'handoff.check', path: OLD, ok: true, nowMs: 200, mtimeMs: 150 }, CFG).state
  const r = reduce(reduce(s, CALLED, CFG).state, done(320000, 9000), CFG)
  expect(r.state).toMatchObject({ phase: 'WATCH', guard: { baseline: null }, lastGoodHandoff: OLD, ...cleared })
})
test('/now with no known path: two failed attempts in a row end in BACKOFF (ref 1.12, 1.9 items 1, 3)', () => {
  let s = reduce(at('WATCH'), now({ tokens: 100000 }), CFG).state
  s = reduce(s, end(100000), CFG).state
  const r1 = reduce(s, end(100000), CFG)
  expect(r1.effects).toEqual([{ type: 'submitAsk', mode: 'forced', tokens: 100000, attempt: 2 }])
  s = reduce(r1.state, end(100000), CFG).state
  const r2 = reduce(s, end(100000, { nowMs: 5 }), CFG)
  expect(r2.state).toMatchObject({ phase: 'BACKOFF', backoff: { sinceMs: 5, turns: 0 } })
  expect(r2.effects).toEqual([CLEAR_BANNER, NONE_TOAST])
})
test('lastGoodHandoff survives settle and is cleared by reset (ref 1.9)', () => {
  const s = reduce(scheduled({ lastGoodHandoff: OLD }), skip(), CFG).state
  expect(s.lastGoodHandoff).toBe(OLD)
  expect(reduce(s, RESET, CFG).state.lastGoodHandoff).toBeNull()
})

// ---------- /auto-compact:now (ref 1.12, 1.18, B.6) ----------
test('/now in WATCH: forced ASKING, attempt 1, banner, submitAsk, reply (ref 1.12, 1.18, B.6)', () => {
  const r = reduce(at('WATCH', { guard: { baseline: 10 } }), now({ focus: 'tests', tokens: 120000 }), CFG)
  expect(r.state).toMatchObject({ phase: 'ASKING', mode: 'forced', askAttempts: 1, focus: 'tests', tokensAtAsk: 120000, guard: null, backoff: null, returnToPaused: false })
  expect(r.effects).toEqual([COMPACTING_BANNER, { type: 'submitAsk', mode: 'forced', focus: 'tests', tokens: 120000, attempt: 1 }, STARTED])
})
test('/now in BACKOFF: backoff cleared, forced ask (ref 1.12, 1.18)', () => {
  const r = reduce(backoff({ backoff: { sinceMs: 0, turns: 2 } }), now({ tokens: 200000 }), CFG)
  expect(r.state).toMatchObject({ phase: 'ASKING', mode: 'forced', askAttempts: 1, backoff: null, tokensAtAsk: 200000 })
  expect(r.effects).toEqual([COMPACTING_BANNER, { type: 'submitAsk', mode: 'forced', tokens: 200000, attempt: 1 }, STARTED])
})
test('/now with no token count: tokensAtAsk null, submitAsk tokens null (ref 1.12)', () => {
  const r = reduce(at('WATCH'), now(), CFG)
  expect(r.state.tokensAtAsk).toBeNull()
  expect(r.effects[1]).toEqual({ type: 'submitAsk', mode: 'forced', tokens: null, attempt: 1 })
})
test('/now ignores the thresholds: below soft still asks (ref 1.12)', () => {
  expect(reduce(at('WATCH'), now({ tokens: 10 }), CFG).state.phase).toBe('ASKING')
})
test('/now in PAUSED: forced ask, returnToPaused, stays-paused reply (ref 1.12, 1.18, B.6)', () => {
  const r = reduce(at('PAUSED', { compactFailures: 3, failures: 3 }), now({ tokens: 200000 }), CFG)
  expect(r.state).toMatchObject({ phase: 'ASKING', mode: 'forced', askAttempts: 1, returnToPaused: true, tokensAtAsk: 200000 })
  expect(r.effects).toEqual([COMPACTING_BANNER, { type: 'submitAsk', mode: 'forced', tokens: 200000, attempt: 1 }, STARTED_PAUSED])
})
test('/now from PAUSED: every way the run ends goes back to PAUSED (ref 1.12)', () => {
  const asked = reduce(at('PAUSED'), now({ tokens: 200000 }), CFG).state
  const compacted = reduce(reduce(asked, end(200000, { answer: READY }), CFG).state, { type: 'handoff.check', path: P, ok: true, nowMs: 0, mtimeMs: 0 }, CFG).state
  const ends: [string, State][] = [
    ['success', reduce(compacted, done(1, 1), CFG).state],
    ['skip', reduce(compacted, skip(), CFG).state],
    ['failure (2nd attempt, no known path)', [1, 2, 3, 4].reduce(s => reduce(s, end(1), CFG).state, asked)],
    ['error', reduce(asked, err(), CFG).state],
    ['reset', reduce(asked, RESET, CFG).state],
  ]
  for (const [name, s] of ends) { expect([name, s.phase, s.returnToPaused]).toEqual([name, 'PAUSED', false]) }
})
test('/now in COUNTDOWN, ASKING or COMPACTING: already running, nothing changes (ref 1.12, 1.18, B.6)', () => {
  for (const s of [at('COUNTDOWN', { mode: 'normal' }), asking(), forced({ returnToPaused: true }), compacting('verifying'), scheduled(), compacting('calling'), compacting('rejected', { rejections: 1 })]) {
    const r = reduce(s, now({ tokens: 400000 }), CFG)
    expect(r.state).toEqual(s); expect(r.effects).toEqual([ALREADY])
  }
})

// ---------- /auto-compact:pause (ref 1.12, 1.18, B.6) ----------
test('pause in WATCH: PAUSED, cancelTimers, banner(null), reply (ref 1.12, 2.6.9 clearUi, B.6)', () => {
  const r = reduce(at('WATCH', { failures: 1 }), PAUSE, CFG)
  expect(r.state).toMatchObject({ phase: 'PAUSED', failures: 1, backoff: null })
  expect(r.effects).toEqual([CANCEL, CLEAR_BANNER, PAUSED_REPLY])
})
test('pause from each phase of a run: PAUSED, run cleared (ref 1.12, 2.6.9)', () => {
  for (const s of [at('COUNTDOWN', { mode: 'forced', tokensAtAsk: 320000 }), forced({ askTurnId: 'a1' }), compacting('verifying'), scheduled({ rejections: 1 }), compacting('rejected', { rejections: 2 }), backoff()]) {
    const r = reduce(s, PAUSE, CFG)
    expect(r.state).toMatchObject({ phase: 'PAUSED', backoff: null, lastGoodHandoff: s.lastGoodHandoff, askTurnId: s.askTurnId, ...cleared })
    expect(r.effects).toEqual([CANCEL, CLEAR_BANNER, PAUSED_REPLY])
  }
})
test('pause during the ask turn: the late HANDOFF-READY is ignored; only the paused reminder (ref 1.12, 1.7.6; docs/deviations.md entry 23)', () => {
  const p = reduce(asking(), PAUSE, CFG).state
  const r = reduce(p, end(200000, { answer: READY }), CFG)
  expect(r.state).toEqual({ ...p, pausedToastStep: 150000 }); expect(r.effects).toEqual([REMIND_SOFT(200000)])
})
test('pause in PAUSED: resume to WATCH, counters 0, reply only (ref 1.12, 1.13, B.6)', () => {
  const r = reduce(at('PAUSED', { failures: 3, compactFailures: 3, lastGoodHandoff: OLD }), PAUSE, CFG)
  expect(r.state).toMatchObject({ phase: 'WATCH', failures: 0, compactFailures: 0 })
  expect(r.effects).toEqual([RESUMED])
})
test('pause toggles: WATCH -> PAUSED -> WATCH (ref 1.12)', () => {
  const p = reduce(at('WATCH'), PAUSE, CFG).state
  expect(p.phase).toBe('PAUSED')
  expect(reduce(p, PAUSE, CFG).state.phase).toBe('WATCH')
})
test('pause during a run begun from PAUSED: reply only, nothing changes, held prompts stay held (ref 1.12, B.6)', () => {
  for (const s of [forced({ returnToPaused: true, held: ['typed'] }), scheduled({ returnToPaused: true, held: ['typed'] })]) {
    const r = reduce(s, PAUSE, CFG)
    expect(r.state).toEqual(s); expect(r.effects).toEqual([RUNNING_PAUSED])
  }
})

// ---------- handler.error (ref 1.13, 1.18, B.4) ----------
test('handler.error in WATCH: failures 1, WATCH, cancelTimers, banner(null), error toast (ref 1.13, B.4)', () => {
  const r = reduce(at('WATCH'), err('boom'), CFG)
  expect(r.state).toMatchObject({ phase: 'WATCH', failures: 1 })
  expect(r.effects).toEqual([CANCEL, CLEAR_BANNER, toast('Auto-compact error: boom')])
})
test('handler.error during a run: settle(WATCH), run cleared (ref 1.13, 2.6.9)', () => {
  const r = reduce(forced({ askAttempts: 2, lastGoodHandoff: OLD }), err('submit failed'), CFG)
  expect(r.state).toMatchObject({ phase: 'WATCH', failures: 1, lastGoodHandoff: OLD, backoff: null, ...cleared })
  expect(r.effects).toEqual([CANCEL, CLEAR_BANNER, toast('Auto-compact error: submit failed')])
})
test('handler.error in BACKOFF: settle(WATCH), backoff cleared (ref 1.13)', () => {
  expect(reduce(backoff(), err(), CFG).state).toMatchObject({ phase: 'WATCH', backoff: null, failures: 1 })
})
test('handler.error at 3: PAUSED with the errors toast, no single-error toast (ref 1.13, B.4)', () => {
  const r = reduce(asking({ failures: 2 }), err('boom'), CFG)
  expect(r.state).toMatchObject({ phase: 'PAUSED', failures: 3, ...cleared })
  expect(r.effects).toContainEqual(toast('Auto-compact paused after 3 consecutive errors: boom'))
  expect(r.effects).not.toContainEqual(toast('Auto-compact error: boom'))
})
test('handler.error in PAUSED: failures +1, stays PAUSED, error toast (ref 1.13)', () => {
  const r = reduce(at('PAUSED', { failures: 1 }), err('boom'), CFG)
  expect(r.state).toMatchObject({ phase: 'PAUSED', failures: 2 })
  expect(r.effects).toContainEqual(toast('Auto-compact error: boom'))
})
test('handler.error in a run begun from PAUSED: PAUSED (ref 1.13)', () => {
  expect(reduce(forced({ returnToPaused: true }), err(), CFG).state).toMatchObject({ phase: 'PAUSED', failures: 1, returnToPaused: false })
})
test('three errors with plain turn ends between still pause (ref 1.13 R12)', () => {
  let s = at('WATCH')
  for (const _ of [1, 2]) { s = reduce(s, err(), CFG).state; s = reduce(s, end(1000), CFG).state }
  const r = reduce(s, err('third'), CFG)
  expect(r.state).toMatchObject({ phase: 'PAUSED', failures: 3 })
  expect(r.effects).toContainEqual(toast('Auto-compact paused after 3 consecutive errors: third'))
})
test('compactFailures is not reset by a HANDOFF-READY (ref 1.13, decision 25)', () => {
  const r = reduce(asking({ compactFailures: 2, failures: 1 }), end(200000, { answer: READY }), CFG)
  expect(r.state).toMatchObject({ phase: 'COMPACTING', compactFailures: 2, failures: 0 })
})

// ---------- reset (ref 1.14, 1.18) ----------
test('reset mid-run: fresh initialState, cancelTimers, banner(null) (ref 1.14, 1.18)', () => {
  const r = reduce(scheduled({ failures: 2, compactFailures: 2, lastGoodHandoff: OLD, askTurnId: 'a1', dropNoticed: true, guard: { baseline: 5 } }), RESET, CFG)
  expect(r.state).toEqual(initialState())
  expect(r.effects).toEqual([CANCEL, CLEAR_BANNER])
})
test('reset with memory notices showing: the band is cleared (ref 1.14)', () => {
  const r = reduce(at('WATCH', { memoryNotices: [{ file: '/m/a.md', rule: 'tabs' }] }), RESET, CFG)
  expect(r.state).toEqual(initialState())
  expect(r.effects).toContainEqual({ type: 'memoryBand', notices: [] })
})
test('reset with no memory notices: no band effect (ref 1.14 "if it was showing")', () => {
  expect(kinds(reduce(asking(), RESET, CFG).effects)).not.toContain('memoryBand')
})
test('reset in PAUSED: stays paused, counters and snapshot kept, askTurnId and dropNoticed cleared (ref 1.14)', () => {
  const r = reduce(at('PAUSED', { failures: 3, compactFailures: 3, lastGoodHandoff: OLD, askTurnId: 'a1', dropNoticed: true }), RESET, CFG)
  expect(r.state).toMatchObject({ phase: 'PAUSED', failures: 3, compactFailures: 3, lastGoodHandoff: OLD, askTurnId: null, dropNoticed: false })
  expect(r.effects).toEqual([])   // ref 1.14 (paused clause): only discard toasts, and nothing is held here
})
test('reset in a run begun from PAUSED: PAUSED (ref 1.14)', () => {
  const r = reduce(forced({ returnToPaused: true, askTurnId: 'a1' }), RESET, CFG)
  expect(r.state).toMatchObject({ phase: 'PAUSED', askTurnId: null, ...cleared })
  expect(r.effects).toEqual([CANCEL, CLEAR_BANNER])   // ref 1.14 "cancelling timers, clearing the banner"; 2.6.9 lead effects (clearUi)
})
