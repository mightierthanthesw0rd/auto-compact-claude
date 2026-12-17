import { test, expect } from 'claude-code/testing'
import { describeDelivery } from '../hooks/lib/ask'
import { reduce, initialState } from '../hooks/lib/reducer'
import type { Effect, Event, State } from '../hooks/lib/reducer'
import { CFG, end, at } from './helpers'

// Expected values from build/0_xfer_photos/BEHAVIOR-AND-IMPLEMENTATION.md (ref), sections 1.6 step 0, 1.10, 1.12-1.14, 1.18, 2.6.9, 2.6.10, B.4, B.6.
// Extended-hold rows cite docs/deviations.md entry 6 and take their values from design item 9 (rows listed in item 20).
const P = '/private/tmp/x/auto-compact/handoff.md'
const OLD = '/private/tmp/old/auto-compact/handoff.md'
const READY = `HANDOFF-READY: ${P} (12 lines)`
const READY_BAD = 'HANDOFF-READY: /private/tmp/x/handoff.md (12 lines)'      // parent is not auto-compact (ref 1.8)
const ASK_TEXT = 'The auto-compact plugin sent a message:\n[auto-compact ask]\nContext is at 200000 tokens.' // ref 1.10
const CLEAR_BANNER = { type: 'banner', text: null }
const CANCEL = { type: 'cancelTimers' }
const SCHEDULE = { type: 'scheduleCompact', delayMs: 1000 }                  // ref 1.5 COMPACT_DELAY_MS
const toast = (text: string) => ({ type: 'toast', text })
const USER = (text: string) => ({ type: 'submitUser', text })                // ref 1.10 Release, 2.6.10
const HOLD_TOAST = (t: string) => toast(`Held until after compaction: ${t}`)  // ref 1.10 Holding, B.4
const DISCARD = (t: string) => toast(`Held message discarded (session changed): ${t}`) // ref 1.10 Discard, B.4
const reAsk = (focus: string | undefined, tokens: number) => ({ type: 'submitAsk', mode: 'forced', focus, tokens, attempt: 2 }) // ref 1.9 item 1

const askStart = (turnId = 'a1', text = ASK_TEXT, isMainAgent = true): Event => ({ type: 'turn.start', isMainAgent, text, turnId, nowMs: 0 })
// A message typed with no turn running carries no turnId (ref 1.10; task brief step 2 gives this exact shape).
const submit = (text: string, over: Partial<Extract<Event, { type: 'prompt.submit' }>> = {}): Event =>
  ({ type: 'prompt.submit', text, turnId: undefined, fromComposer: true, isCommand: false, hasAttachments: false, isMeta: false, fromSelf: false, ...over })
const overAsk = (text: string, turnId = 'a1') => submit(text, { turnId })
// mtimeMs 1000 is after the fixtures' runStartMs 500: written during this run (docs/deviations.md entry 18)
const check = (ok: boolean, nowMs = 1000, path = P): Event => ({ type: 'handoff.check', path, ok, nowMs, mtimeMs: 1000 })
const done = (nowMs = 10000): Event => ({ type: 'compact.result', nowMs, result: { tokensBefore: 61200, tokensAfter: 9800 } })
const skip = (): Event => ({ type: 'compact.result', nowMs: 10000, result: { skip: 'hook said no' } })
const rejected = (message = 'turn running'): Event => ({ type: 'compact.result', nowMs: 10000, result: { rejected: true, message } })
const CALLED: Event = { type: 'compact.called' }
const PAUSE: Event = { type: 'command.pause' }
const RESET: Event = { type: 'reset' }

const asking = (over: Partial<State> = {}) => at('ASKING', { mode: 'normal', tokensAtAsk: 200000, runStartMs: 500, ...over })
const forced = (over: Partial<State> = {}) => asking({ mode: 'forced', tokensAtAsk: 320000, askAttempts: 1, focus: 'tests', ...over })
const compacting = (step: State['compact'], over: Partial<State> = {}) =>
  at('COMPACTING', { mode: 'normal', compact: step, tokensAtAsk: 200000, runStartMs: 500, ...over })
const verifying = (over: Partial<State> = {}) => compacting('verifying', over)
const scheduled = (over: Partial<State> = {}) => compacting('scheduled', { lastGoodHandoff: P, ...over })
const users = (effects: Effect[]) => effects.filter(e => e.type === 'submitUser')

// A held prompt: appended to `held`, effects holdPrompt and the hold toast (ref 1.10 Holding; order between the two not stated).
const expectHeld = (r: { state: State; effects: Effect[] }, held: string[], toastText: string) => {
  expect(r.state.held).toEqual(held)
  expect(r.effects.length).toBe(2)
  expect(r.effects).toContainEqual({ type: 'holdPrompt' })
  expect(r.effects).toContainEqual(HOLD_TOAST(toastText))
}
const expectPass = (s: State, e: Event) => {
  const r = reduce(s, e, CFG)
  expect(r.state).toEqual(s); expect(r.effects).toEqual([])
}

// ---------- Recording the ask turn (ref 1.10, 1.18 "turn.start main agent = our ask") ----------
test('ask turn.start, tag on line 1: askTurnId recorded, no effects (ref 1.10 "any of the first three lines")', () => {
  const r = reduce(asking(), askStart('a1', '[auto-compact ask]\nContext is at 200000 tokens.'), CFG)
  expect(r.state.askTurnId).toBe('a1'); expect(r.effects).toEqual([])
})
test('ask turn.start, tag on line 3: askTurnId recorded (ref 1.10)', () => {
  expect(reduce(asking(), askStart('a3', 'line one\nline two\n[auto-compact ask]'), CFG).state.askTurnId).toBe('a3')
})
test('turn.start with the tag on line 4: not the ask, askTurnId stays null (ref 1.10)', () => {
  expect(reduce(asking(), askStart('t4', 'one\ntwo\nthree\n[auto-compact ask]'), CFG).state.askTurnId).toBeNull()
})
test("Alden's message turn.start: not the ask, askTurnId stays null (ref 1.10, 1.18)", () => {
  expect(reduce(asking(), askStart('t1', 'please also fix the tests'), CFG).state.askTurnId).toBeNull()
})
test('subagent turn.start with the ask text: nothing (ref 1.2 item 2, 1.18)', () => {
  expectPass(asking(), askStart('s1', ASK_TEXT, false))
})

// ---------- The hold rule (ref 1.10, 1.18 "prompt.submit over the ask turn, composer, plain text | hold") ----------
test('plain composer prompt over the ask turn: held, holdPrompt and hold toast (ref 1.10, 1.18, B.4)', () => {
  const s = asking({ askTurnId: 'a1' })
  const r = reduce(s, overAsk('also rename foo'), CFG)
  expectHeld(r, ['also rename foo'], 'also rename foo')
  expect(r.state).toEqual({ ...s, held: ['also rename foo'] })
})
test('second held prompt appends in the order typed (ref 1.10)', () => {
  const s = reduce(asking({ askTurnId: 'a1' }), overAsk('one'), CFG).state
  expectHeld(reduce(s, overAsk('two'), CFG), ['one', 'two'], 'two')
})
test('hold toast shows the first 60 characters; held keeps the full text (ref 1.10, B.4, 2.6.10)', () => {
  const long = 'x'.repeat(70)
  expectHeld(reduce(asking({ askTurnId: 'a1' }), overAsk(long), CFG), [long], 'x'.repeat(60))
})
test('hold toast counts code points: a surrogate pair at 60 is kept whole (ref 2.6.10 first60)', () => {
  const text = 'a'.repeat(59) + '😀' + 'b'
  expectHeld(reduce(asking({ askTurnId: 'a1' }), overAsk(text), CFG), [text], 'a'.repeat(59) + '😀')
})
for (const [name, over] of [
  ['not from the composer', { fromComposer: false }],
  ['a slash command', { isCommand: true }],
  ['with attachments', { hasAttachments: true }],
  ['a meta prompt', { isMeta: true }],
  ['over another turn', { turnId: 'other' }],
  ['with no turnId', { turnId: undefined }],
] as const) {
  test(`prompt over the ask turn ${name}: passes (ref 1.10 "all of", 1.18 "prompt.submit otherwise | passes")`, () => {
    const s = asking({ askTurnId: 'a1' })
    const e = submit('hi', { turnId: 'a1', ...over })
    // Not held. A delivery not from the composer is consumed by the ask turn, so it sets the wake and joins
    // the wake's list with its line (docs/deviations.md entries 22, 25).
    if (name === 'not from the composer') {
      const r = reduce(s, e, CFG)
      expect(r.state).toEqual({ ...s, wake: true, missed: [describeDelivery('hi')] }); expect(r.effects).toEqual([])
    } else expectPass(s, e)
  })
}
test('prompts outside the ask turn pass: WATCH, COUNTDOWN, ASKING before the ask turn, BACKOFF, PAUSED (ref 1.10, 1.18)', () => {
  for (const s of [at('WATCH'), at('COUNTDOWN', { mode: 'normal' }), asking(), at('BACKOFF', { backoff: { sinceMs: 0, turns: 0 } }), at('PAUSED')]) {
    expectPass(s, submit('hi'))
    expectPass(s, submit('hi', { turnId: 't1' }))
  }
})
test('pause during the ask turn: a prompt over that still-running turn is held, and its end releases it after the paused reminder (ref 1.10, 1.6 step 0, 2.6.9 askTurnId survives; docs/deviations.md entry 23)', () => {
  const p = reduce(asking({ askTurnId: 'a1' }), PAUSE, CFG).state
  expect(p).toMatchObject({ phase: 'PAUSED', askTurnId: 'a1' })
  const h = reduce(p, overAsk('typed'), CFG)
  expectHeld(h, ['typed'], 'typed')
  const r = reduce(h.state, end(200000, { answer: READY }), CFG)
  expect(r.state).toMatchObject({ phase: 'PAUSED', askTurnId: null, held: [], pausedToastStep: 150000 })
  expect(r.effects).toEqual([toast('Auto-compact is paused, and the context (200000 tokens) is past the soft threshold (150000). Run /auto-compact:pause to resume.'), USER('typed')])
})

// ---------- The ask turn's end (ref 1.6 step 0, 1.10 Release, R20) ----------
test('ask turn ends with no marker (1st): askTurnId cleared, held released, stays ASKING (ref 1.6 step 0, 1.10)', () => {
  const r = reduce(asking({ askTurnId: 'a1', held: ['a', 'b'] }), end(200000), CFG)
  expect(r.state).toMatchObject({ phase: 'ASKING', noMarkerTurns: 1, askTurnId: null, held: [] })
  expect(r.effects).toEqual([USER('a\n\nb')])
})
for (const reason of ['aborted', 'refusal', 'error'] as const) {
  test(`ask turn ends ${reason}: askTurnId cleared, held released, run otherwise untouched (ref 1.6 step 0, 1.10, R20)`, () => {
    const s = asking({ askTurnId: 'a1', held: ['a'] })
    const r = reduce(s, end(200000, { reason }), CFG)
    expect(r.state).toEqual({ ...s, askTurnId: null, held: [] })
    expect(r.effects).toEqual([USER('a')])
  })
}
test('subagent turn end during the ask turn: nothing, askTurnId and held kept (ref 1.6 step 0 "from the main agent")', () => {
  expectPass(asking({ askTurnId: 'a1', held: ['a'] }), end(200000, { isMainAgent: false, answer: READY }))
})
test('ask turn ends with a valid HANDOFF-READY: COMPACTING, held stay held, no submitUser (ref 1.6 step 0, 1.10 "not released while COMPACTING")', () => {
  const r = reduce(asking({ askTurnId: 'a1', held: ['a'] }), end(200000, { answer: READY }), CFG)
  expect(r.state).toMatchObject({ phase: 'COMPACTING', compact: 'verifying', askTurnId: null, held: ['a'] })
  expect(r.effects).toEqual([{ type: 'verifyHandoff', path: P }])
})

// ---------- Release on the ask-path settle points (ref 1.10 Release, 2.6.9 "then release"; owed by Task 11) ----------
test('ask turn ends NOT-NOW: BACKOFF, Not now toast, then exactly one submitUser (ref 1.10, 1.6 steps 0 and 5, 2.6.9)', () => {
  let s = reduce(asking(), askStart('a1'), CFG).state
  s = reduce(s, overAsk('a'), CFG).state
  const r = reduce(s, end(200000, { answer: 'NOT-NOW: mid-edit' }), CFG)
  expect(r.state).toMatchObject({ phase: 'BACKOFF', askTurnId: null, held: [] })
  expect(r.effects).toEqual([CLEAR_BANNER, toast('Not now: mid-edit'), USER('a')])
})
test('ask turn ends with a bad path, normal: BACKOFF, path toast, then one submitUser (ref 1.10, 1.7.3, 2.6.9)', () => {
  const r = reduce(asking({ askTurnId: 'a1', held: ['a'] }), end(200000, { answer: READY_BAD }), CFG)
  expect(r.state).toMatchObject({ phase: 'BACKOFF', askTurnId: null, held: [] })
  expect(r.effects).toEqual([CLEAR_BANNER, toast('Handoff path rejected, not an auto-compact handoff file: /private/tmp/x/handoff.md'), USER('a')])
})
test('no-marker timeout (2nd), normal: BACKOFF, log, then submitUser (ref 1.10, 1.7.3, 2.6.9)', () => {
  const r = reduce(asking({ noMarkerTurns: 1, held: ['a'] }), end(200000), CFG)
  expect(r.state).toMatchObject({ phase: 'BACKOFF', held: [] })
  expect(r.effects).toEqual([CLEAR_BANNER, { type: 'log', text: 'auto-compact: no marker after 2 turn ends; treated as not-now' }, USER('a')])
})
test('forced re-ask (attempt 2) from a bad path at the ask turn end: submitAsk, the held prompts wait (ref 1.10, 1.9 item 1, 2.6.10; docs/deviations.md entry 24)', () => {
  const r = reduce(forced({ askTurnId: 'a1', held: ['a'] }), end(320000, { answer: READY_BAD }), CFG)
  expect(r.state).toMatchObject({ phase: 'ASKING', askAttempts: 2, askTurnId: null, held: ['a'] })
  expect(r.effects).toEqual([reAsk('tests', 320000)])
})
test('forced re-ask (attempt 2) from the 2nd marker-less turn: submitAsk, the held prompts wait (ref 1.10, 1.9 item 1; docs/deviations.md entry 24)', () => {
  const r = reduce(forced({ noMarkerTurns: 1, held: ['a'] }), end(320000), CFG)
  expect(r.state).toMatchObject({ phase: 'ASKING', askAttempts: 2, held: ['a'] })
  expect(r.effects).toEqual([reAsk('tests', 320000)])
})

// ---------- Held prompts wait through the forced re-ask (docs/deviations.md entry 24) ----------
test('forced ask 1 ends on a bad path: the re-ask result is released once (onTurnComplete): held stay held, no replay (docs/deviations.md entry 24)', () => {
  // forcedFailure runs inside onTurnEnd and no longer wraps its re-ask in release; onTurnComplete's
  // release on the result sees the submitAsk and keeps the held prompts (and a pending wake) waiting.
  const r = reduce(forced({ askTurnId: 'a1', held: ['a'], wake: true }), end(320000, { answer: READY_BAD }), CFG)
  expect(r.state).toMatchObject({ phase: 'ASKING', askAttempts: 2, noMarkerTurns: 0, compact: 'idle', askTurnId: null, held: ['a'], wake: true })
  expect(r.effects).toEqual([reAsk('tests', 320000)])
})
test('a prompt typed over the forced ask 2 joins held; on the compaction success one submitUser replays both in order, then the wake (docs/deviations.md entry 24)', () => {
  let s = reduce(forced({ askTurnId: 'a1', held: ['a'], wake: true }), end(320000, { answer: READY_BAD }), CFG).state
  expect(s).toMatchObject({ phase: 'ASKING', askAttempts: 2, held: ['a'], wake: true })
  s = reduce(s, askStart('a2', ASK_TEXT), CFG).state
  expect(s.askTurnId).toBe('a2')
  const h = reduce(s, overAsk('b', 'a2'), CFG)
  expectHeld(h, ['a', 'b'], 'b')
  s = reduce(h.state, end(320000, { answer: READY }), CFG).state
  expect(s).toMatchObject({ phase: 'COMPACTING', compact: 'verifying', held: ['a', 'b'], wake: true })
  s = reduce(s, check(true), CFG).state
  const r = reduce(s, done(), CFG)
  expect(r.state.held).toEqual([])
  expect(r.effects).toEqual([CLEAR_BANNER, toast('Auto-compacted 61200 -> 9800'), USER('a\n\nb'), { type: 'submitWake', id: 1, missed: [] }])
})
test('a prompt typed over the forced ask 2 joins held; on the forced fallback failure one submitUser replays both after the failure toast (docs/deviations.md entry 24)', () => {
  let s = reduce(forced({ askTurnId: 'a1', held: ['a'] }), end(320000, { answer: READY_BAD }), CFG).state
  s = reduce(s, askStart('a2', ASK_TEXT), CFG).state
  s = reduce(s, overAsk('b', 'a2'), CFG).state
  expect(s.held).toEqual(['a', 'b'])
  // Ask 2's turn ends on a bad path again: the second failed attempt, no known path: the forced fallback fails.
  const r = reduce(s, end(320000, { answer: READY_BAD }), CFG)
  expect(r.state).toMatchObject({ phase: 'BACKOFF', held: [], compactFailures: 1 })
  expect(r.effects).toEqual([CLEAR_BANNER, toast('Forced handoff failed twice; not compacting: no handoff file is known for this session'), USER('a\n\nb')])
})
test('ask.dropped on the forced ask 2: BACKOFF, then one submitUser with everything held across ask 1 and ask 2 (docs/deviations.md entry 24; decision 53)', () => {
  // Ask 1's turn ends on a bad path: the re-ask (attempt 2) goes out, its turn not started yet, and the
  // prompts held earlier in the run wait through it. The engine refuses the re-ask: the drop's settle replays them all.
  const s = reduce(forced({ askTurnId: 'a1', held: ['a', 'b'] }), end(320000, { answer: READY_BAD }), CFG).state
  expect(s).toMatchObject({ phase: 'ASKING', askAttempts: 2, askTurnId: null, held: ['a', 'b'] })
  const r = reduce(s, { type: 'ask.dropped', reason: 'blocked', nowMs: 7000 }, CFG)
  expect(r.state).toMatchObject({ phase: 'BACKOFF', held: [] })
  expect(users(r.effects)).toEqual([USER('a\n\nb')]); expect(r.effects.at(-1)).toEqual(USER('a\n\nb'))
})
test('first marker-less ask turn end in normal mode: the held prompts and the wake still go out, unchanged (docs/deviations.md entry 24)', () => {
  const r = reduce(asking({ askTurnId: 'a1', held: ['a'], wake: true }), end(200000), CFG)
  expect(r.state).toMatchObject({ phase: 'ASKING', noMarkerTurns: 1, askTurnId: null, held: [], wake: false })
  expect(r.effects).toEqual([USER('a'), { type: 'submitWake', id: 1, missed: [] }])
})
test('forced failure, no known path: BACKOFF, none toast, then submitUser (ref 1.10, 1.9 item 3, B.4; docs/deviations.md entry 18)', () => {
  const r = reduce(forced({ askAttempts: 2, askTurnId: 'a1', held: ['a'] }), end(320000, { answer: READY_BAD }), CFG)
  expect(r.state).toMatchObject({ phase: 'BACKOFF', held: [] })
  expect(r.effects).toEqual([CLEAR_BANNER, toast('Forced handoff failed twice; not compacting: no handoff file is known for this session'), USER('a')])
})
test('forced fallback re-checks the known path: COMPACTING verifying, held stay held (ref 1.10 not released, 1.9 item 2; docs/deviations.md entry 18)', () => {
  const r = reduce(forced({ askAttempts: 2, noMarkerTurns: 1, lastGoodHandoff: OLD, held: ['a'] }), end(320000), CFG)
  expect(r.state).toMatchObject({ phase: 'COMPACTING', compact: 'verifying', fallbackCheck: true, held: ['a'] })
  expect(users(r.effects)).toEqual([])
})
test('forced fallback re-check fails: BACKOFF, then submitUser last (ref 1.10; docs/deviations.md entry 18)', () => {
  const s = reduce(forced({ askAttempts: 2, noMarkerTurns: 1, lastGoodHandoff: OLD, held: ['a'] }), end(320000), CFG).state
  const r = reduce(s, { type: 'handoff.check', path: OLD, ok: true, nowMs: 2000, mtimeMs: 10 }, CFG)
  expect(r.state).toMatchObject({ phase: 'BACKOFF', held: [] })
  expect(r.effects.at(-1)).toEqual(USER('a'))
})
test('refused ask: BACKOFF, then submitUser last (ref 1.10 "a refused ask", 1.16, 2.6.9)', () => {
  const r = reduce(asking({ held: ['a'] }), { type: 'ask.dropped', reason: 'blocked', nowMs: 7000 }, CFG)
  expect(r.state).toMatchObject({ phase: 'BACKOFF', held: [] })
  expect(users(r.effects)).toEqual([USER('a')]); expect(r.effects.at(-1)).toEqual(USER('a'))
})
test('handler error: settle(WATCH), error toast, then submitUser (ref 1.10, 1.13, 2.6.9)', () => {
  const r = reduce(asking({ held: ['a'] }), { type: 'handler.error', message: 'boom' }, CFG)
  expect(r.state).toMatchObject({ phase: 'WATCH', held: [] })
  expect(r.effects).toEqual([CANCEL, CLEAR_BANNER, toast('Auto-compact error: boom'), USER('a')])
})
test('pause: PAUSED, reply, then submitUser (ref 1.10, 1.12, 2.6.9)', () => {
  const r = reduce(asking({ held: ['a'] }), PAUSE, CFG)
  expect(r.state).toMatchObject({ phase: 'PAUSED', held: [] })
  expect(r.effects).toEqual([CANCEL, CLEAR_BANNER, { type: 'reply', text: 'Auto-compact paused' }, USER('a')])
})
test('resume from PAUSED: held released once, reply (ref 1.10, 1.12)', () => {
  const r = reduce(at('PAUSED', { held: ['a'] }), PAUSE, CFG)
  expect(r.state).toMatchObject({ phase: 'WATCH', held: [] })
  expect(users(r.effects)).toEqual([USER('a')]); expect(r.effects).toContainEqual({ type: 'reply', text: 'Auto-compact resumed' })
})

// ---------- Release and non-release in COMPACTING (ref 1.10, 1.7.4, 1.13) ----------
test('success: banner(null), done toast, then one submitUser (ref 1.10, 1.7.4, 2.6.9)', () => {
  const r = reduce(scheduled({ held: ['a'] }), done(), CFG)
  expect(r.state).toMatchObject({ phase: 'WATCH', held: [] })
  expect(r.effects).toEqual([CLEAR_BANNER, toast('Auto-compacted 61200 -> 9800'), USER('a')])
})
test('skip: banner(null), skip toast, then submitUser (ref 1.10, 1.7.4)', () => {
  const r = reduce(scheduled({ held: ['a'] }), skip(), CFG)
  expect(r.state).toMatchObject({ phase: 'BACKOFF', held: [] })
  expect(r.effects).toEqual([CLEAR_BANNER, toast('Auto-compact skipped: hook said no'), USER('a')])
})
test('failed file check, normal: BACKOFF, missing toast, then submitUser (ref 1.10, 1.7.4)', () => {
  const r = reduce(verifying({ held: ['a'] }), check(false), CFG)
  expect(r.state).toMatchObject({ phase: 'BACKOFF', held: [] })
  expect(r.effects).toEqual([CLEAR_BANNER, toast(`Handoff file missing or empty: ${P}`), USER('a')])
})
test('passed file check: scheduled, held stay held (ref 1.10 "not released while COMPACTING")', () => {
  const r = reduce(verifying({ held: ['a'] }), check(true), CFG)
  expect(r.state).toMatchObject({ compact: 'scheduled', held: ['a'] }); expect(users(r.effects)).toEqual([])
})
test('single compaction rejection: held stay held (ref 1.10 not released)', () => {
  const r = reduce(scheduled({ held: ['a'] }), rejected(), CFG)
  expect(r.state).toMatchObject({ compact: 'rejected', held: ['a'] }); expect(r.effects).toEqual([])
})
test('turn end in COMPACTING (rejected retry or other): held stay held (ref 1.10, 1.6 step 3a)', () => {
  for (const s of [compacting('rejected', { rejections: 1, held: ['a'] }), scheduled({ held: ['a'] })]) {
    const r = reduce(s, end(200000), CFG)
    expect(r.state.held).toEqual(['a']); expect(users(r.effects)).toEqual([])
  }
})
test('third rejection, handler-error path: error toast, then submitUser (ref 1.10 "the compaction-failure path", 1.13)', () => {
  const r = reduce(scheduled({ rejections: 2, held: ['a'] }), rejected('turn running'), CFG)
  expect(r.state).toMatchObject({ phase: 'WATCH', held: [] })
  expect(r.effects).toEqual([CANCEL, CLEAR_BANNER, toast('Auto-compact error: compaction failed 3 times: turn running'), USER('a')])
})
test('third rejection, compactFailures reaches 3: PAUSED, toast, then submitUser (ref 1.10, 1.13)', () => {
  const r = reduce(scheduled({ rejections: 2, compactFailures: 2, held: ['a'] }), rejected('turn running'), CFG)
  expect(r.state).toMatchObject({ phase: 'PAUSED', held: [] })
  expect(r.effects).toEqual([CANCEL, CLEAR_BANNER, toast('Auto-compact paused: compaction failed in 3 runs in a row: turn running'), USER('a')])
})

// ---------- Discard on reset (ref 1.10 Discard, 1.14, B.4) ----------
test('reset mid-run: one discard toast each in order, no submitUser, fresh state (ref 1.10, 1.14)', () => {
  const long = 'y'.repeat(70)
  const r = reduce(scheduled({ held: ['a', long], askTurnId: 'a1' }), RESET, CFG)
  expect(r.state).toEqual(initialState())
  expect(r.effects.filter(e => e.type === 'toast')).toEqual([DISCARD('a'), DISCARD('y'.repeat(60))])
  expect(users(r.effects)).toEqual([])
})
test('reset in PAUSED with held prompts: one discard toast each, stays PAUSED, counters kept (ref 1.14 paused clause, 1.10; owed by Task 12)', () => {
  const r = reduce(at('PAUSED', { held: ['a', 'b'], failures: 3, compactFailures: 3 }), RESET, CFG)
  expect(r.state).toMatchObject({ phase: 'PAUSED', held: [], failures: 3, compactFailures: 3 })
  expect(r.effects).toEqual([DISCARD('a'), DISCARD('b')])
})
test('reset in a run begun from PAUSED with held prompts: discarded, PAUSED (ref 1.14, 1.10)', () => {
  const r = reduce(forced({ returnToPaused: true, askTurnId: 'a1', held: ['a'] }), RESET, CFG)
  expect(r.state).toMatchObject({ phase: 'PAUSED', held: [], askTurnId: null })
  expect(r.effects).toContainEqual(DISCARD('a')); expect(users(r.effects)).toEqual([])
})

// ---------- Extended hold: held in the wait before the compact call (docs/deviations.md entry 6; design items 9, 20) ----------
test('plain message in verifying with no turnId: held (docs/deviations.md entry 6; design item 9 inWait)', () => {
  const s = verifying()
  const r = reduce(s, submit('m'), CFG)
  expectHeld(r, ['m'], 'm'); expect(r.state).toEqual({ ...s, held: ['m'] })
})
test('plain message in verifying over some other turn: held, inWait needs no turn id match (docs/deviations.md entry 6; design item 9)', () => {
  expectHeld(reduce(verifying(), submit('m', { turnId: 't9' }), CFG), ['m'], 'm')
})
test('held in scheduled after a passed file check (docs/deviations.md entry 6; design item 9)', () => {
  const s = reduce(verifying(), check(true), CFG).state
  expectHeld(reduce(s, submit('m'), CFG), ['m'], 'm')
})
test('held in verifying and in scheduled reached through the forced fallback (docs/deviations.md entries 6, 18; design item 9)', () => {
  let s = reduce(forced({ askAttempts: 2, noMarkerTurns: 1, lastGoodHandoff: OLD }), end(320000), CFG).state
  expect(s.compact).toBe('verifying')
  const r1 = reduce(s, submit('m'), CFG); expectHeld(r1, ['m'], 'm')
  s = reduce(r1.state, check(true, 1000, OLD), CFG).state
  expect(s.compact).toBe('scheduled')
  expectHeld(reduce(s, submit('n'), CFG), ['m', 'n'], 'n')
})
// turnStartMs 500: the turn that ran the skill started before the file was written (docs/deviations.md entry 18).
for (const [name, from] of [['WATCH', at('WATCH', { turnStartMs: 500 })], ['BACKOFF', at('BACKOFF', { backoff: { sinceMs: 0, turns: 1 }, turnStartMs: 500 })]] as const) {
  test(`handoff run by hand accepted from ${name}: held in verifying and in scheduled (docs/deviations.md entry 6; design item 9)`, () => {
    let s = reduce(from, end(100000, { answer: READY }), CFG).state
    expect(s).toMatchObject({ phase: 'COMPACTING', compact: 'verifying' })
    const r1 = reduce(s, submit('one'), CFG); expectHeld(r1, ['one'], 'one')
    s = reduce(r1.state, check(true), CFG).state
    expectHeld(reduce(s, submit('two'), CFG), ['one', 'two'], 'two')
  })
}
test('held in scheduled when a refused call is retried, after the turn end that set the retry timer (docs/deviations.md entry 6; design items 9, 20)', () => {
  const t = reduce(compacting('rejected', { rejections: 1, lastGoodHandoff: P }), end(200000), CFG)
  expect(t.state.compact).toBe('scheduled'); expect(t.effects).toEqual([SCHEDULE])
  expectHeld(reduce(t.state, submit('m'), CFG), ['m'], 'm')
})
test('not held in calling or in rejected (docs/deviations.md entry 6; design item 9)', () => {
  for (const s of [compacting('calling', { lastGoodHandoff: P }), compacting('rejected', { rejections: 1, lastGoodHandoff: P })]) {
    expectPass(s, submit('m'))
    expectPass(s, submit('m', { turnId: 't1' }))
  }
})
for (const step of ['verifying', 'scheduled'] as const) {
  for (const [name, over] of [
    ['a command', { isCommand: true }],
    ['a message with attachments', { hasAttachments: true }],
    ['a meta prompt', { isMeta: true }],
    ['a message not from the prompt box', { fromComposer: false }],
  ] as const) {
    test(`${step}: ${name} passes (docs/deviations.md entry 6; design item 9 plain)`, () => {
      expectPass(compacting(step, { lastGoodHandoff: P }), submit('m', over))
    })
  }
}
test('compact.called with held messages: calling, held kept, no effects; a later message passes (docs/deviations.md entry 6; design item 9)', () => {
  const s = scheduled({ held: ['a'] })
  const r = reduce(s, CALLED, CFG)
  expect(r.state).toEqual({ ...s, compact: 'calling' }); expect(r.effects).toEqual([])
  expectPass(r.state, submit('b'))
})

// Releases of messages held in the wait (docs/deviations.md entry 6; design item 20). Each run holds 'w' in the wait, then ends.
const heldInWait = (s: State) => reduce(s, submit('w'), CFG).state
test('wait-held message sent on a success, after the success toast (docs/deviations.md entry 6; design item 20; ref 1.10)', () => {
  const s = reduce(heldInWait(scheduled()), CALLED, CFG).state
  const r = reduce(s, done(), CFG)
  expect(r.state.held).toEqual([])
  expect(r.effects).toEqual([CLEAR_BANNER, toast('Auto-compacted 61200 -> 9800'), USER('w')])
})
test('wait-held message sent on a skip, after the skip toast (docs/deviations.md entry 6; design item 20)', () => {
  const r = reduce(reduce(heldInWait(scheduled()), CALLED, CFG).state, skip(), CFG)
  expect(r.effects).toEqual([CLEAR_BANNER, toast('Auto-compact skipped: hook said no'), USER('w')])
})
test('wait-held message sent on a failed file check in a normal run, after the missing toast (docs/deviations.md entry 6; design item 20)', () => {
  const r = reduce(heldInWait(verifying()), check(false), CFG)
  expect(r.state).toMatchObject({ phase: 'BACKOFF', held: [] })
  expect(r.effects).toEqual([CLEAR_BANNER, toast(`Handoff file missing or empty: ${P}`), USER('w')])
})
test('wait-held message stays held on the forced second ask, and goes out at the run end (docs/deviations.md entries 6, 24; design item 20; ref 1.9 item 1)', () => {
  const r = reduce(heldInWait(verifying({ mode: 'forced', askAttempts: 1, tokensAtAsk: 320000, focus: 'f' })), check(false), CFG)
  expect(r.state).toMatchObject({ phase: 'ASKING', askAttempts: 2, held: ['w'] })
  expect(r.effects).toEqual([reAsk('f', 320000)])
})
test('wait-held message sent on the third rejection, after the error toast (docs/deviations.md entry 6; design item 20)', () => {
  const r = reduce(heldInWait(scheduled({ rejections: 2 })), rejected('turn running'), CFG)
  expect(r.state.held).toEqual([])
  expect(r.effects).toEqual([CANCEL, CLEAR_BANNER, toast('Auto-compact error: compaction failed 3 times: turn running'), USER('w')])
})
test('wait-held message sent on a pause, after the reply (docs/deviations.md entry 6; design item 20)', () => {
  const r = reduce(heldInWait(scheduled()), PAUSE, CFG)
  expect(r.state).toMatchObject({ phase: 'PAUSED', held: [] })
  expect(r.effects).toEqual([CANCEL, CLEAR_BANNER, { type: 'reply', text: 'Auto-compact paused' }, USER('w')])
})
test('wait-held message discarded on reset, one toast (docs/deviations.md entry 6; design item 20; ref 1.10 Discard)', () => {
  const r = reduce(heldInWait(verifying()), RESET, CFG)
  expect(r.state).toEqual(initialState())
  expect(r.effects).toContainEqual(DISCARD('w')); expect(users(r.effects)).toEqual([])
})

// ---------- Review Focus 3: one replay of everything held across the ask turn and the wait ----------
test('a over the ask turn, b in verifying, c in scheduled, then success: one submitUser a\\n\\nb\\n\\nc after the success toast (ref 1.10; docs/deviations.md entry 6)', () => {
  let s = reduce(asking(), askStart('a1'), CFG).state
  s = reduce(s, overAsk('a'), CFG).state
  s = reduce(s, end(200000, { answer: READY }), CFG).state
  expect(s).toMatchObject({ phase: 'COMPACTING', compact: 'verifying', askTurnId: null, held: ['a'] })
  s = reduce(s, submit('b'), CFG).state
  s = reduce(s, check(true), CFG).state
  s = reduce(s, submit('c'), CFG).state
  s = reduce(s, CALLED, CFG).state
  expect(s.held).toEqual(['a', 'b', 'c'])
  const r = reduce(s, done(), CFG)
  expect(r.state.held).toEqual([])
  expect(users(r.effects)).toEqual([USER('a\n\nb\n\nc')])
  expect(r.effects).toEqual([CLEAR_BANNER, toast('Auto-compacted 61200 -> 9800'), USER('a\n\nb\n\nc')])
})
