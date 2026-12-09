// The wake after a run (docs/deviations.md entry 22). A message delivered into the running ask turn
// that the plugin does not hold (a subagent's report, a background job's notice) is consumed by that
// turn: the ask says to do no other work there, so the model only notes it. Nothing else would then
// start a turn, so the session sat idle until the user typed (observed live, 3 of 3 runs with
// `GATE=9 bash tests/e2e/drive-goahead.sh s1`). The reducer now records such a delivery (`wake`) and,
// once the ask turn is over and the run is neither compacting nor sending an ask of its own, emits one
// `submitWake`, after any held prompts' replay. With no such delivery nothing changes.

import { test, expect, describe } from 'claude-code/testing'
import { initialState, reduce } from '../hooks/lib/reducer'
import type { Effect, Event, State } from '../hooks/lib/reducer'
import { CFG, end, at } from './helpers'

// Fixtures as in reducer-hold.test.ts (same event shapes).
const P = '/private/tmp/x/auto-compact/handoff.md'
const READY = `HANDOFF-READY: ${P} (12 lines)`
const ASK_TEXT = 'The auto-compact plugin sent a message:\n[auto-compact ask]\nContext is at 200000 tokens.' // ref 1.10
const WAKE_TEXT = 'The auto-compact plugin sent a message:\n[auto-compact wake]\nA message arrived.'
const CLEAR_BANNER = { type: 'banner', text: null }
const SCHEDULE = { type: 'scheduleCompact', delayMs: 1000 }                  // ref 1.5 COMPACT_DELAY_MS
const WAKE = { type: 'submitWake' }
const toast = (text: string) => ({ type: 'toast', text })
const USER = (text: string) => ({ type: 'submitUser', text })                // ref 1.10 Release, 2.6.10

const askStart = (turnId = 'a1', text = ASK_TEXT, isMainAgent = true): Event => ({ type: 'turn.start', isMainAgent, text, turnId, nowMs: 0 })
const submit = (text: string, over: Partial<Extract<Event, { type: 'prompt.submit' }>> = {}): Event =>
  ({ type: 'prompt.submit', text, turnId: undefined, fromComposer: true, isCommand: false, hasAttachments: false, isMeta: false, fromSelf: false, ...over })
const overAsk = (text: string, turnId = 'a1') => submit(text, { turnId })
// mtimeMs 1000 is after the fixtures' runStartMs 500: written during this run (docs/deviations.md entry 18)
const check = (ok: boolean, nowMs = 1000, path = P): Event => ({ type: 'handoff.check', path, ok, nowMs, mtimeMs: 1000 })
const done = (nowMs = 10000): Event => ({ type: 'compact.result', nowMs, result: { tokensBefore: 61200, tokensAfter: 9800 } })
const rejected: Event = { type: 'compact.result', nowMs: 10000, result: { rejected: true, message: 'a turn is running' } }
const skipped: Event = { type: 'compact.result', nowMs: 10000, result: { skip: 'a hook vetoed it' } }
const CALLED: Event = { type: 'compact.called' }

const asking = (over: Partial<State> = {}) => at('ASKING', { mode: 'normal', tokensAtAsk: 200000, runStartMs: 500, ...over })
const wakes = (effects: Effect[]) => effects.filter(e => e.type === 'submitWake')
// Every effect that puts a prompt into the session: the ask, the replay, the wake.
const prompts = (effects: Effect[]) => effects.filter(e => e.type === 'submitAsk' || e.type === 'submitUser' || e.type === 'submitWake')

// The ask turn is running: ASKING, its turn id recorded (decision 35; as reducer-hold.test.ts line 146).
const inAskTurn = (over: Partial<State> = {}): State => reduce(asking(over), askStart('a1'), CFG).state

// A delivery into the ask turn that is not Alden typing in the composer. isMeta true is the shape a
// subagent's report may take, false a background shell job's notice (the live runs saw a shell job only).
const notice = (text: string, isMeta: boolean, over: Partial<Extract<Event, { type: 'prompt.submit' }>> = {}): Event =>
  submit(text, { turnId: 'a1', fromComposer: false, isCommand: false, hasAttachments: false, isMeta, ...over })
const REPORT = notice('Agent "explore" finished: all 14 tests pass.', true)
const JOB = notice('Background shell job "npm test" completed (exit code 0).', false)

// Run a list of events from a state; collect every effect.
const run = (s: State, events: Event[]): { state: State; effects: Effect[] } => {
  const effects: Effect[] = []
  let state = s
  for (const e of events) {
    const r = reduce(state, e, CFG)
    state = r.state
    effects.push(...r.effects)
  }
  return { state, effects }
}
// The compaction-success path (reducer-hold.test.ts lines 370-382).
const SUCCESS: Event[] = [end(200000, { answer: READY }), check(true), CALLED, done()]
// The not-now path: the ask turn ends with a NOT-NOW marker; the run settles to BACKOFF.
const NOT_NOW: Event[] = [end(200000, { answer: 'NOT-NOW: mid-edit' })]

describe('a delivery consumed by the ask turn is followed by one wake when the run ends', () => {
  for (const [label, delivery] of [['a subagent report (isMeta)', REPORT], ['a background job notice (not meta)', JOB]] as const) {
    test(`${label}: not held, recorded, and the success path ends with one wake after the toast`, () => {
      const s = inAskTurn()
      const d = reduce(s, delivery, CFG)
      // Not held: no effect, nothing added to held; only the wake flag is set.
      expect(d.effects).toEqual([])
      expect(d.state).toEqual({ ...s, wake: true })
      const tail = run(d.state, SUCCESS)
      expect(tail.state).toMatchObject({ phase: 'WATCH', askTurnId: null, held: [], wake: false })
      expect(tail.effects).toEqual([
        { type: 'verifyHandoff', path: P },
        { type: 'rememberHandoff', path: P },
        SCHEDULE,
        CLEAR_BANNER,
        toast('Auto-compacted 61200 -> 9800'),
        WAKE,
      ])
    })
    test(`${label}: the not-now path ends with one wake after the toast`, () => {
      const d = reduce(inAskTurn(), delivery, CFG)
      const tail = run(d.state, NOT_NOW)
      expect(tail.state).toMatchObject({ phase: 'BACKOFF', askTurnId: null, held: [], wake: false })
      expect(tail.effects).toEqual([CLEAR_BANNER, toast('Not now: mid-edit'), WAKE])
    })
  }

  test('no delivery: the success and not-now paths end with no wake (unchanged)', () => {
    const ok = run(inAskTurn(), SUCCESS)
    expect(prompts(ok.effects)).toEqual([])
    expect(ok.state.wake).toBe(false)
    const nn = run(inAskTurn(), NOT_NOW)
    expect(prompts(nn.effects)).toEqual([])
  })

  test('several deliveries in one ask turn: one wake', () => {
    const t = run(inAskTurn(), [REPORT, JOB, JOB, ...SUCCESS])
    expect(wakes(t.effects)).toEqual([WAKE])
  })

  test('contrast: a plain composer prompt typed over the ask turn is held and replayed, with no wake', () => {
    const t = run(inAskTurn(), [overAsk('also rename foo'), ...SUCCESS])
    expect(prompts(t.effects)).toEqual([USER('also rename foo')])
  })

  test('a held prompt and a delivery: the replay goes first, then the wake', () => {
    const t = run(inAskTurn(), [JOB, overAsk('also rename foo'), ...SUCCESS])
    expect(prompts(t.effects)).toEqual([USER('also rename foo'), WAKE])
    expect(t.effects.slice(-3)).toEqual([toast('Auto-compacted 61200 -> 9800'), USER('also rename foo'), WAKE])
  })
})

describe('what counts as a delivery', () => {
  const counts = (e: Event, s = inAskTurn()) => reduce(s, e, CFG).state.wake
  test('not counted: the plugin\'s own prompt (its ask, its replay, its wake), even over the ask turn', () => {
    expect(counts(notice(WAKE_TEXT, false, { fromSelf: true }))).toBe(false)
    expect(counts(notice('replayed words', false, { fromSelf: true }))).toBe(false)
    expect(counts(notice(ASK_TEXT, false, { fromSelf: true }))).toBe(false)
  })
  test('not counted: a command (it runs in a turn of its own)', () => {
    expect(counts(notice('/loop-check', false, { isCommand: true }))).toBe(false)
  })
  test('not counted: anything typed in the composer (a person is there); held or not', () => {
    expect(counts(overAsk('held'))).toBe(false)
    expect(counts(submit('with a picture', { turnId: 'a1', hasAttachments: true }))).toBe(false)
    expect(counts(submit('meta from the box', { turnId: 'a1', isMeta: true }))).toBe(false)
  })
  test('not counted: a prompt that starts its own turn (no turn id), or one over another turn', () => {
    expect(counts(notice('idle notice', false, { turnId: undefined }))).toBe(false)
    expect(counts(notice('over another turn', false, { turnId: 'other' }))).toBe(false)
    // No ask turn at all: WATCH with a running ordinary turn.
    expect(counts(notice('ordinary', false, { turnId: 't1' }), at('WATCH'))).toBe(false)
  })
  test('not counted: a delivery in the wait before the compact call (no turn is running; it starts its own)', () => {
    const s = at('COMPACTING', { mode: 'normal', compact: 'scheduled' })
    expect(counts(notice('during the wait', false, { turnId: undefined }), s)).toBe(false)
  })
  test('counted: another plugin\'s message delivered into the ask turn', () => {
    expect(counts(notice('The lab plugin sent a message:\nhi', false))).toBe(true)
  })
  test('the plugin\'s own ask and wake turns are not ask turns for a wake: the wake turn does not record a turn id', () => {
    const s = reduce(at('WATCH'), askStart('w1', WAKE_TEXT), CFG).state
    expect(s.askTurnId).toBe(null)
    expect(reduce(s, notice('during the wake turn', false, { turnId: 'w1' }), CFG).state.wake).toBe(false)
  })
})

describe('every way a run ends', () => {
  test('a failed handoff check in normal mode backs off, then wakes', () => {
    const t = run(inAskTurn(), [JOB, end(200000, { answer: READY }), check(false)])
    expect(t.state.phase).toBe('BACKOFF')
    expect(t.effects.slice(-2)).toEqual([toast(`Handoff file missing or empty: ${P}`), WAKE])
  })
  test('a skipped compaction backs off, then wakes', () => {
    const t = run(inAskTurn(), [JOB, end(200000, { answer: READY }), check(true), CALLED, skipped])
    expect(t.state.phase).toBe('BACKOFF')
    expect(t.effects.slice(-2)).toEqual([toast('Auto-compact skipped: a hook vetoed it'), WAKE])
  })
  test('a rejected compaction keeps the wake until the retried compaction ends the run', () => {
    let t = run(inAskTurn(), [JOB, end(200000, { answer: READY }), check(true), CALLED, rejected])
    expect(wakes(t.effects)).toEqual([])
    expect(t.state).toMatchObject({ phase: 'COMPACTING', compact: 'rejected', wake: true })
    // The turn that blocked the call ends: the compaction is scheduled again; still no wake.
    t = run(t.state, [end(200000, { answer: 'done' })])
    expect(wakes(t.effects)).toEqual([])
    t = run(t.state, [CALLED, done()])
    expect(t.effects.slice(-2)).toEqual([toast('Auto-compacted 61200 -> 9800'), WAKE])
  })
  test('three rejections (a handler failure) end the run, then wake', () => {
    let t = run(inAskTurn(), [JOB, end(200000, { answer: READY }), check(true), CALLED, rejected])
    for (let i = 0; i < 2; i++) t = run(t.state, [end(200000, { answer: 'x' }), CALLED, rejected])
    expect(t.state.phase).toBe('WATCH')
    expect(t.effects.slice(-2)).toEqual([toast('Auto-compact error: compaction failed 3 times: a turn is running'), WAKE])
  })
  test('forced mode: an ask turn that answers with no marker wakes now; the wake turn\'s end brings the re-ask, with no second wake (decision 1, revised)', () => {
    const forced = inAskTurn({ mode: 'forced', askAttempts: 1 })
    let t = run(forced, [JOB, end(200000, { answer: 'no marker' })])
    expect(t.state).toMatchObject({ phase: 'ASKING', noMarkerTurns: 1, wake: false })
    expect(t.effects).toEqual([WAKE])
    // The wake's own turn ends with no marker: the second marker-less turn end is a failed attempt, so the re-ask.
    t = run(t.state, [askStart('w1', WAKE_TEXT), end(200000, { answer: 'handled the notice' })])
    expect(t.effects).toEqual([{ type: 'submitAsk', mode: 'forced', tokens: 200000, attempt: 2 }])
    // Attempt 2 compacts with no new delivery: no further wake.
    t = run(t.state, [askStart('a2'), ...SUCCESS])
    expect(t.state.phase).toBe('WATCH')
    expect(prompts(t.effects)).toEqual([])
  })
  test('a forced re-ask from a failed check keeps the wake for the run\'s end', () => {
    const forced = inAskTurn({ mode: 'forced', askAttempts: 1 })
    let t = run(forced, [JOB, end(200000, { answer: READY }), check(false)])
    expect(prompts(t.effects)).toEqual([{ type: 'submitAsk', mode: 'forced', tokens: 200000, attempt: 2 }])
    expect(t.state.wake).toBe(true)
    t = run(t.state, [askStart('a2'), ...SUCCESS])
    expect(wakes(t.effects)).toEqual([WAKE])
  })
  test('the forced fallback\'s failure ends the run, then wakes', () => {
    // Attempt 2's handoff fails its check; the fallback re-checks the same path (entry 18), which fails too.
    let t = run(inAskTurn({ mode: 'forced', askAttempts: 2 }), [JOB, end(200000, { answer: READY }), check(false)])
    expect(t.state).toMatchObject({ phase: 'COMPACTING', fallbackCheck: true, wake: true })
    expect(prompts(t.effects)).toEqual([])
    t = run(t.state, [check(false)])
    expect(t.state.phase).toBe('BACKOFF')
    expect(t.effects.slice(-2)).toEqual([toast(`Forced handoff failed twice; not compacting: handoff file missing or empty: ${P}`), WAKE])
  })
  for (const mode of ['normal', 'forced'] as const) {
    for (const reason of ['error', 'refusal'] as const) {
      test(`${mode} mode: after an ask turn that ends ${reason}, the wake turn's end is only the first marker-less turn: the run still waits, with no second wake`, () => {
        let t = run(inAskTurn({ mode, askAttempts: mode === 'forced' ? 1 : 0 }), [JOB, end(200000, { reason, answer: '' })])
        expect(t.effects).toEqual([WAKE])
        t = run(t.state, [askStart('w1', WAKE_TEXT), end(200000, { answer: 'handled the notice' })])
        expect(t.state).toMatchObject({ phase: 'ASKING', mode, noMarkerTurns: 1, askTurnId: null, wake: false, wakeAfterStop: false })
        expect(t.effects).toEqual([])
      })
      test(`${mode} mode: an ask turn that ends ${reason} leaves the run waiting in ASKING, so the wake goes out now (decision 1, revised)`, () => {
        const t = run(inAskTurn({ mode, askAttempts: mode === 'forced' ? 1 : 0 }), [JOB, end(200000, { reason, answer: '' })])
        expect(t.state).toMatchObject({ phase: 'ASKING', askTurnId: null, wake: false })
        expect(t.effects).toEqual([WAKE])
      })
    }
  }
  test('normal mode: an ask turn that answers with no marker wakes now; the wake turn\'s end closes the run as a not-now, with no second wake (decision 1)', () => {
    let t = run(inAskTurn(), [JOB, end(200000, { answer: 'no marker' })])
    expect(t.state).toMatchObject({ phase: 'ASKING', noMarkerTurns: 1, wake: false })
    expect(t.effects).toEqual([WAKE])
    // The wake's own turn ends with no marker: the second marker-less turn end is a not-now.
    t = run(t.state, [askStart('w1', WAKE_TEXT), end(200000, { answer: 'handled the notice' })])
    expect(t.state.phase).toBe('BACKOFF')
    expect(t.effects).toEqual([CLEAR_BANNER, { type: 'log', text: 'auto-compact: no marker after 2 turn ends; treated as not-now' }])
  })
  for (const mode of ['normal', 'forced'] as const) {
    test(`${mode} mode: an aborted ask turn (the user pressed Stop) sends no wake; the user's next turn end does, once (decision 1, revised)`, () => {
      let t = run(inAskTurn({ mode, askAttempts: mode === 'forced' ? 1 : 0 }), [JOB, end(200000, { reason: 'aborted', answer: '' })])
      expect(t.state).toMatchObject({ phase: 'ASKING', askTurnId: null, noMarkerTurns: 0, wake: true, wakeAfterStop: true })
      expect(t.effects).toEqual([])
      // A subagent's turn end is not the user's turn: nothing.
      t = run(t.state, [end(200000, { isMainAgent: false, answer: 'sub' })])
      expect(prompts(t.effects)).toEqual([])
      // The user's next main turn ends: the run still waits (one marker-less turn), and the wake goes out now.
      t = run(t.state, [{ type: 'turn.start', isMainAgent: true, text: 'carry on', turnId: 'u1', nowMs: 0 }, end(200000, { answer: 'reply 1' })])
      expect(t.state).toMatchObject({ phase: 'ASKING', noMarkerTurns: 1, wake: false, wakeAfterStop: false })
      expect(t.effects).toEqual([WAKE])
      // The next turn end (the wake's) settles the run (normal) or re-asks (forced): no second wake, then or later.
      t = run(t.state, [end(200000, { answer: 'reply 2' })])
      expect(wakes(t.effects)).toEqual([])
      if (mode === 'forced') t = run(t.state, [askStart('a2'), ...SUCCESS])
      expect(wakes(t.effects)).toEqual([])
      expect(t.state.phase).toBe(mode === 'forced' ? 'WATCH' : 'BACKOFF')
    })
  }
  test('an aborted ask turn, then the run ends before the user\'s next turn end (a pause): one wake at the pause, none at the turn end', () => {
    let t = run(inAskTurn(), [JOB, end(200000, { reason: 'aborted', answer: '' }), { type: 'command.pause' }])
    expect(wakes(t.effects)).toEqual([WAKE])
    expect(t.state).toMatchObject({ phase: 'PAUSED', wake: false, wakeAfterStop: false })
    t = run(t.state, [end(200000, { answer: 'reply' })])
    expect(prompts(t.effects)).toEqual([])
  })
  test('an aborted ask turn, then the user\'s next turn ends with a handoff (COMPACTING): the wake waits for the run\'s end, once', () => {
    let t = run(inAskTurn(), [JOB, end(200000, { reason: 'aborted', answer: '' })])
    t = run(t.state, [end(200000, { answer: READY })])
    expect(t.state).toMatchObject({ phase: 'COMPACTING', wake: true, wakeAfterStop: false })
    expect(prompts(t.effects)).toEqual([])
    t = run(t.state, [check(true), CALLED, done()])
    expect(t.effects.slice(-2)).toEqual([toast('Auto-compacted 61200 -> 9800'), WAKE])
  })
  test('an aborted ask turn, then /clear or resume (reset): the next turn end sends no wake', () => {
    let t = run(inAskTurn(), [JOB, end(200000, { reason: 'aborted', answer: '' }), { type: 'reset' }])
    expect(t.state).toEqual(initialState())
    t = run(t.state, [end(200000, { answer: 'reply' })])
    expect(prompts(t.effects)).toEqual([])
  })
  test('an aborted ask turn with no delivery: nothing is armed, and nothing goes out', () => {
    const t = run(inAskTurn(), [end(200000, { reason: 'aborted', answer: '' }), end(200000, { answer: 'reply' })])
    expect(t.state).toMatchObject({ wake: false, wakeAfterStop: false })
    expect(prompts(t.effects)).toEqual([])
  })
  test('a Stop after the run already ended (paused during the ask turn) holds the wake too; resume does not send it; the user\'s next turn end does, once', () => {
    let t = run(inAskTurn(), [JOB, { type: 'command.pause' }, end(200000, { reason: 'aborted', answer: '' })])
    expect(t.state).toMatchObject({ phase: 'PAUSED', wake: true, wakeAfterStop: true })
    expect(prompts(t.effects)).toEqual([])
    // Resume is not a turn end nor a run end: still held.
    t = run(t.state, [{ type: 'command.pause' }])
    expect(t.state).toMatchObject({ phase: 'WATCH', wake: true, wakeAfterStop: true })
    expect(prompts(t.effects)).toEqual([])
    // No token count on these turn ends, so WATCH's token gate starts no countdown.
    t = run(t.state, [end(undefined, { answer: 'reply' })])
    expect(t.effects).toEqual([WAKE])
    t = run(t.state, [end(undefined, { answer: 'reply 2' })])
    expect(prompts(t.effects)).toEqual([])
  })
  test('a second Stop (the next main turn ends aborted) keeps holding; the first turn end not aborted releases it, once', () => {
    let t = run(inAskTurn(), [JOB, end(200000, { reason: 'aborted', answer: '' })])
    t = run(t.state, [end(200000, { reason: 'aborted', answer: '' })])
    expect(t.state).toMatchObject({ phase: 'ASKING', wake: true, wakeAfterStop: true })
    expect(prompts(t.effects)).toEqual([])
    t = run(t.state, [end(200000, { reason: 'error', answer: '' })])
    expect(t.effects).toEqual([WAKE])
    expect(t.state).toMatchObject({ wake: false, wakeAfterStop: false })
  })
  test('a second Stop, then the run ends first (a pause): one wake at the run\'s end, none at the next turn end', () => {
    let t = run(inAskTurn(), [JOB, end(200000, { reason: 'aborted', answer: '' }), end(200000, { reason: 'aborted', answer: '' }), { type: 'command.pause' }])
    expect(wakes(t.effects)).toEqual([WAKE])
    t = run(t.state, [end(200000, { answer: 'reply' })])
    expect(prompts(t.effects)).toEqual([])
  })
  test('a pause while the compaction call is in flight ends the run and wakes; the late result sends no second wake', () => {
    let t = run(inAskTurn(), [JOB, end(200000, { answer: READY }), check(true), CALLED])
    expect(t.state).toMatchObject({ phase: 'COMPACTING', compact: 'calling', wake: true })
    t = run(t.state, [{ type: 'command.pause' }])
    expect(t.state).toMatchObject({ phase: 'PAUSED', wake: false })
    expect(t.effects.slice(-2)).toEqual([{ type: 'reply', text: 'Auto-compact paused' }, WAKE])
    t = run(t.state, [done()])
    expect(t.effects).toEqual([toast('Auto-compacted 61200 -> 9800')])
  })
  test('a pause during the ask turn: the wake waits for the ask turn to end, then goes out once', () => {
    let t = run(inAskTurn(), [JOB, { type: 'command.pause' }])
    expect(t.state).toMatchObject({ phase: 'PAUSED', askTurnId: 'a1', wake: true })
    expect(wakes(t.effects)).toEqual([])
    // A second delivery into the same ask turn.
    t = run(t.state, [REPORT, end(200000, { answer: READY })])
    expect(t.state).toMatchObject({ phase: 'PAUSED', askTurnId: null, wake: false })
    expect(wakes(t.effects)).toEqual([WAKE])
  })
  test('a handler error during the compaction ends the run, then wakes', () => {
    const t = run(inAskTurn(), [JOB, end(200000, { answer: READY }), check(true), { type: 'handler.error', message: 'boom' }])
    expect(t.state.phase).toBe('WATCH')
    expect(t.effects.slice(-2)).toEqual([toast('Auto-compact error: boom'), WAKE])
  })
  test('/clear or resume (reset) discards a pending wake: the next run end sends none', () => {
    const t = run(inAskTurn(), [JOB, { type: 'reset' }])
    expect(t.state).toEqual(initialState())
    expect(prompts(t.effects)).toEqual([])
    const later = run(t.state, [end(200000, { answer: 'ok' })])
    expect(prompts(later.effects)).toEqual([])
  })
  test('a wake goes out once: a later settle sends no second one', () => {
    const t = run(inAskTurn(), [JOB, ...NOT_NOW])
    expect(wakes(t.effects)).toEqual([WAKE])
    const later = run(t.state, [{ type: 'command.pause' }, { type: 'command.pause' }])
    expect(prompts(later.effects)).toEqual([])
  })
})
