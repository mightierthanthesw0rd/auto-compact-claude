import { describeDelivery, type DeliveryOrigin } from './ask'
import { ASK_TAG, BANNER_COMPACTING, COMPACT_DELAY_MS, LOOP_GUARD_TOKENS, PAUSED_TOAST_STEP_TOKENS, bannerCountdown, bannerPaused, pausedReminder } from './constants'
import { isHandoffPath, parseMarkers } from './markers'

export type Mode = 'normal' | 'forced'
export type Phase = 'WATCH' | 'COUNTDOWN' | 'ASKING' | 'COMPACTING' | 'BACKOFF' | 'PAUSED'
export type Config = { softThreshold: number; hardThreshold: number; retryTurns: number; retryMinutes: number; countdownSeconds: number }
export type State = {
  phase: Phase; mode: Mode | null; focus?: string
  askAttempts: number           // forced mode, 0..2
  noMarkerTurns: number         // while ASKING
  backoff: { sinceMs: number; turns: number } | null
  guard: { baseline: number | null } | null   // loop guard; null = inactive
  tokensAtAsk: number | null    // token count seen when the ask was triggered
  failures: number              // consecutive handler errors
  lastGoodHandoff: string | null   // the path of the last handoff that passed its check; the forced fallback re-checks it (docs/deviations.md entry 18)
  compact: 'idle' | 'verifying' | 'scheduled' | 'calling' | 'rejected'   // extended hold (docs/deviations.md)
  rejections: number            // consecutive compaction rejections in this run (R17: the third is a handler failure)
  compactFailures: number       // consecutive failed compactions (a run whose compaction was rejected 3 times); reset only by a successful compaction, resume an
  returnToPaused: boolean       // /auto-compact:now was run from PAUSED (spec 4.16): every settle goes back to PAUSED
  memoryNotices: { file: string; rule: string }[]   // shown in the memory band until Alden's next message (spec 4.15)
  askTurnId: string | null      // the main-agent turn running the plugin's ask; null once it ends (decision 35)
  askPending: boolean           // an ask was submitted and its turn has not started yet (entry 24)
  held: string[]                // Alden's prompts typed during the ask turn or the wait before the compact call, replayed as one when the run ends (decision 35)   // extended hold (docs/deviations.md)
  dropNoticed: boolean          // a refused ask was toasted and no ask has been delivered since: later drops only log (decision 53)
  runStartMs: number | null     // the run's start: a handoff must be modified at or after it (docs/deviations.md entry 18)
  turnStartMs: number | null    // the clock at the latest main-agent turn start (a handoff run by hand is checked against it)
  fallbackCheck: boolean        // the file check out now is the forced fallback's: a failure ends the run (entry 18)
  runHandoffPath: string | null // the last valid handoff path a HANDOFF-READY named in this run, checked or not (entry 18)
  wake: boolean                 // a message not held was delivered into the ask turn and so went unhandled; one wake follows (entry 22)
  wakeRetry: boolean            // the host refused this episode's wake once: the next send is the retry, and a second refusal gives up (entry 22)
  wakeHold: boolean             // that refusal stands until a main-agent turn ends not aborted (the host takes input again); held till then (entry 22)
  wakeSeq: number               // the id of the last wake sent; never reset, so a late refusal names a wake that is still current or not (entry 22)
  wakeOut: boolean              // wake `wakeSeq` awaits the host's answer: cleared by its answer or a reset, so a late refusal is ignored (entry 22)
  missed: string[]              // one line per delivery consumed by ask turns, in arrival order; the next wake lists them (entry 25)
  wakeMissed: string[]          // what the wake now out listed, kept until the host takes it, so a refusal's retry carries the same list (entry 25)
  pausedToastStep: number       // the highest reminder step toasted in this pause, 0 for none; re-armed below soft, by resume and reset (entry 23)
  pauseCause: string | null     // what an automatic pause was for, shown in the band line; null for the user's pause (entry 23)
}
export type Event =
  | { type: 'turn.complete'; nowMs: number; isMainAgent: boolean; reason: 'answer' | 'aborted' | 'refusal' | 'error'; tokens?: number; answer: string }
  | { type: 'countdown.done'; nowMs: number }
  // ok: a non-empty file. mtimeMs: its modification time; absent when the stat failed or gave none.
  | { type: 'handoff.check'; path: string; ok: boolean; nowMs: number; mtimeMs?: number }
  | { type: 'compact.called' }   // extended hold (docs/deviations.md)
  | { type: 'compact.result'; nowMs: number; result: { tokensBefore?: number; tokensAfter?: number } | { skip: string } | { rejected: true; message?: string } }
  | { type: 'command.now'; nowMs: number; focus?: string; tokens?: number }
  | { type: 'command.pause' }
  | { type: 'turn.start'; isMainAgent: boolean; text: string; turnId: string; nowMs: number }   // cancels a countdown (decision 41); clears the memory band unless it is a plugi
  | { type: 'prompt.submit'; text: string; turnId?: string; fromComposer: boolean; isCommand: boolean; hasAttachments: boolean; isMeta: boolean; fromSelf: boolean; origin?: DeliveryOrigin }   // a prompt ab
  | { type: 'ask.dropped'; reason: string; nowMs: number }   // the engine refused the ask: `$.prompt.submit` resolved `{ drop }` (decision 53)
  | { type: 'wake.refused'; id: number; reason: string }   // the engine refused wake `id`: `$.prompt.submit` resolved `{ drop }` (entry 22)
  | { type: 'wake.sent'; id: number }                       // the engine took wake `id` (entry 22)
  | { type: 'handler.error'; message: string }
  | { type: 'reset' }
export type Effect =
  | { type: 'banner'; text: string | null }
  | { type: 'startCountdown'; ms: number }
  | { type: 'cancelTimers' }
  | { type: 'submitAsk'; mode: Mode; focus?: string; tokens: number | null; attempt: 1 | 2 }
  | { type: 'verifyHandoff'; path: string }
  | { type: 'scheduleCompact'; delayMs: number }
  | { type: 'toast'; text: string }
  | { type: 'log'; text: string }
  | { type: 'memoryNotice'; file: string; rule: string }      // prefixed log line + toast, always
  | { type: 'memoryBand'; notices: { file: string; rule: string }[] }   // full list to show; [] clears the band
  | { type: 'rememberHandoff'; path: string }
  | { type: 'reply'; text: string }
  | { type: 'holdPrompt' }                                     // drop the prompt being submitted: it is held (decision 35)
  | { type: 'submitUser'; text: string }                       // replay held prompts as Alden's own message (decision 35)
  | { type: 'restoreHeld'; text: string }                      // after a Stop, put the held prompts back in the prompt box (docs/deviations.md entry 24)
  | { type: 'submitWake'; id: number; missed: string[] }       // the wake after a run, as the plugin's own message, listing what it follows up (entries 22, 25)

const DEFAULTS: Config = {
  softThreshold: 200_000,
  hardThreshold: 350_000,
  retryTurns: 3,
  retryMinutes: 5,
  countdownSeconds: 20,
}

export function initialState(): State {
  return {
    phase: 'WATCH',
    mode: null,
    askAttempts: 0,
    noMarkerTurns: 0,
    backoff: null,
    guard: null,
    tokensAtAsk: null,
    failures: 0,
    lastGoodHandoff: null,
    compact: 'idle',
    rejections: 0,
    compactFailures: 0,
    returnToPaused: false,
    memoryNotices: [],
    askTurnId: null,
    askPending: false,
    held: [],
    dropNoticed: false,
    runStartMs: null,
    turnStartMs: null,
    fallbackCheck: false,
    runHandoffPath: null,
    wake: false,
    wakeRetry: false,
    wakeHold: false,
    wakeSeq: 0,
    wakeOut: false,
    missed: [],
    wakeMissed: [],
    pausedToastStep: 0,
    pauseCause: null,
  }
}

// The band line while paused (docs/deviations.md entry 23), or null for none. Shown in phase PAUSED only: during
// a /now run from PAUSED the compacting banner is up, and /auto-compact:pause would only reply. The adapter draws
// it from the machine's state, not from `$.state` (which the host clears on /clear while the pause lives on), and
// redraws the band whenever it changes, so no effect is needed.
export function pausedLine(state: State): string | null {
  return state.phase === 'PAUSED' ? bannerPaused(state.pauseCause) : null
}

// Positive finite numbers are kept (non-integers as given); anything else
// falls back to the default. `allowZero` lets 0 through (countdownSeconds).
function pick(raw: unknown, fallback: number, allowZero = false): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback
  if (raw > 0 || (allowZero && raw === 0)) return raw
  return fallback
}

export function normalizeConfig(raw: Partial<Record<keyof Config, unknown>>): Config {
  const softThreshold = pick(raw.softThreshold, DEFAULTS.softThreshold)
  const hardThreshold = Math.max(pick(raw.hardThreshold, DEFAULTS.hardThreshold), softThreshold)
  return {
    softThreshold,
    hardThreshold,
    retryTurns: pick(raw.retryTurns, DEFAULTS.retryTurns),
    retryMinutes: pick(raw.retryMinutes, DEFAULTS.retryMinutes),
    countdownSeconds: pick(raw.countdownSeconds, DEFAULTS.countdownSeconds, true),
  }
}

type Result = { state: State; effects: Effect[] }

export function reduce(state: State, event: Event, cfg: Config): Result {
  switch (event.type) {
    case 'turn.complete':
      return onTurnComplete(state, event, cfg)
    case 'countdown.done':
      return onCountdownDone(state, event.nowMs)
    case 'handoff.check':
      return onHandoffCheck(state, event, cfg)
    case 'compact.called':   // extended hold (docs/deviations.md)
      return onCompactCalled(state)
    case 'compact.result':
      return onCompactResult(state, event)
    case 'command.now':
      return onNow(state, event)
    case 'command.pause':
      return onPause(state)
    case 'turn.start':
      return onTurnStart(state, event)
    case 'prompt.submit':
      return onPromptSubmit(state, event)
    case 'ask.dropped':
      return onAskDropped(state, event)
    case 'wake.refused':
      return onWakeRefused(state, event)
    case 'wake.sent':
      return onWakeSent(state, event)
    case 'handler.error':
      return onHandlerError(state, event)
    case 'reset':
      return onReset(state)
    default:
      return { state, effects: [] }
  }
}

// Turn-end order:
//   0. A main-agent turn end that is not an answer, while COMPACTING with compact 'rejected' (the
//      engine refused the compaction because a turn ran, and that turn then ended without an answer:
//      a Stop, a refusal or an error): the run ends with no compaction, settle(BACKOFF), one toast,
//      and the held prompts and a due wake go out as at any run end. An aborted end with held
//      prompts instead settles without the toast and restores them to the prompt box (entry 24).
//      Not a failed compaction: compactFailures and failures are untouched (docs/deviations.md entry 24).
//   1. Ignore turn ends that are not from the main agent or are not answers; these return the input
//      state untouched. A missing token count never blocks marker handling in any phase; it only
//      skips the WATCH token gate and the BACKOFF threshold check (spec 8, 4.13, 4.15).
//   2. Parse markers and compute the memory effects (one memoryNotice per MEMORY-WRITTEN line, then
//      one memoryBand with the full list). They surface in every phase and are appended after the
//      phase effects.
//   3. PAUSED: stop, with only a reminder toast if the token count reached a new step (onPausedTurn,
//      docs/deviations.md entry 23), then the memory effects.
//   3a. COMPACTING with compact 'rejected' (the engine refused while a turn ran): schedule the
//      compaction again, before any marker handling.
//   4. HANDOFF-READY, in every phase except COMPACTING (PAUSED is already handled). A bad path is a
//      failed attempt in forced mode while ASKING (forcedFailure), otherwise BACKOFF.
//   5. NOT-NOW: normal mode only, in ASKING, WATCH and BACKOFF. Otherwise it counts as no marker.
//   6. No marker: ASKING counts noMarkerTurns (the second one is a not-now in normal mode and a
//      failed attempt in forced mode); BACKOFF counts turns and may re-ask; WATCH runs the Task 3
//      token gate.
// Decision 35: a main-agent turn end while askTurnId is set is the ask turn's end (any reason). It
// clears askTurnId, and releases the held prompts unless the run is now COMPACTING, or the result
// sends the forced re-ask (they are then released when that run ends, through settle). The wake, if due, goes out with them (entry 22), whatever
// the ask turn's ending: an answer, `error`, `refusal`, or `aborted` (a Stop or another cancellation) alike.
// A wake the host refused (onWakeRefused) is held (`wakeHold`) until a main-agent turn ends not `aborted`: after a
// person's Stop the host refuses input until they send some, and such a turn end shows it took input again. That
// turn end clears the hold, and an aborted one (another Stop) puts it back while the retry is pending, so nothing
// goes out right after any Stop; the wake then goes out at the first release that allows it: this turn end, or, if
// this turn end leaves the run COUNTDOWN or COMPACTING (or sends the forced re-ask), that run's ask turn end or
// its end. A run end with no such turn end since (a pause, a resume, a handler error) keeps it held.
// `failures` (R12) is reset to 0 only on evidence that the cycle works: a parsed HANDOFF-READY or
// NOT-NOW marker on a handled turn end, in any phase except PAUSED. A plain turn end, or one with
// MEMORY-WRITTEN lines alone, keeps the count, so three failed asks in a row pause (spec 8).
// The other resets are a compaction success, resume and reset. `compactFailures` is NOT reset here
// (decision 25): a HANDOFF-READY does not prove the run will compact, so only a successful compaction
// ends the streak.
function onTurnComplete(
  state: State,
  e: Extract<Event, { type: 'turn.complete' }>,
  cfg: Config,
): Result {
  if (!e.isMainAgent) return onTurnEnd(state, e, cfg)
  // Entry 22: a turn end that is not aborted lifts the hold on a refused wake; an aborted one (another Stop) puts
  // it back while that retry is still pending, so nothing goes out right after any Stop.
  const stopped = e.reason === 'aborted'
  const hold = stopped ? state.wakeHold || (state.wake && state.wakeRetry) : false
  const base = hold === state.wakeHold ? state : { ...state, wakeHold: hold }
  if (base.askTurnId === null) {
    const r = onTurnEnd(base, e, cfg)
    // Entry 22: the retry of a refused wake, now that the hold is off. Only when it can go now: called while
    // COMPACTING, release would replay held prompts before the compaction. And not while an ask is pending
    // (submitted, its turn not started yet — entry 24): then neither held prompts nor the retry go out on an
    // unrelated turn end; both wait until that ask's turn or the run ends, even when nothing is held. Once
    // the ask turn has started and ended (e.g. aborted by Stop), askPending is false, so the user's next
    // answered turn still sends the retry in ASKING.
    const retry = r.state.wake && r.state.wakeRetry && !r.state.wakeHold && r.state.phase !== 'COMPACTING' && !r.state.askPending
    return retry ? release(r) : r
  }
  const r = onTurnEnd({ ...base, askTurnId: null }, e, cfg)
  return r.state.phase === 'COMPACTING' ? r : release(r)
}

function onTurnEnd(
  state: State,
  e: Extract<Event, { type: 'turn.complete' }>,
  cfg: Config,
): Result {
  // 0.
  if (e.isMainAgent && e.reason !== 'answer' && state.phase === 'COMPACTING' && state.compact === 'rejected') {
    // Entry 24: after a Stop the host refuses even asUser submits ("the session was stopped and
    // nobody has sent input since"), so with held prompts the run settles without a toast and the
    // adapter puts them back in the prompt box (one outcome-aware toast there), not sends them.
    // Every aborted end is treated alike, as in entry 22: turn.complete does not tell a person's
    // Stop from another plugin's `$.turn.abort`.
    if (e.reason === 'aborted' && state.held.length > 0) {
      return settle(state, 'BACKOFF', { nowMs: e.nowMs, restoreHeld: true })
    }
    return settle(state, 'BACKOFF', {
      nowMs: e.nowMs,
      effects: [{ type: 'toast', text: `Auto-compact: not compacting; a turn ended (${e.reason}) before the compaction could run` }],
    })
  }

  // 1.
  if (!e.isMainAgent || e.reason !== 'answer') return { state, effects: [] }

  // 2.
  const markers = parseMarkers(e.answer)
  const memoryEffects: Effect[] = []
  let notices = state.memoryNotices
  if (markers.memoryWritten.length > 0) {
    notices = [...state.memoryNotices, ...markers.memoryWritten.map(m => ({ file: m.file, rule: m.rule }))]
    for (const m of markers.memoryWritten) memoryEffects.push({ type: 'memoryNotice', file: m.file, rule: m.rule })
    memoryEffects.push({ type: 'memoryBand', notices })
  }
  const isEvidence = (markers.handoffReady !== undefined || markers.notNow !== undefined) && state.phase !== 'PAUSED'
  const base: State = { ...state, failures: isEvidence ? 0 : state.failures, memoryNotices: notices }
  const done = (r: Result): Result => ({ state: r.state, effects: [...r.effects, ...memoryEffects] })

  // 3.
  if (base.phase === 'PAUSED') return done(onPausedTurn(base, e.tokens, cfg))

  // 3a.
  if (base.phase === 'COMPACTING' && base.compact === 'rejected') {
    return done({
      state: { ...base, compact: 'scheduled' },
      effects: [{ type: 'scheduleCompact', delayMs: COMPACT_DELAY_MS }],
    })
  }

  // 4.
  if (markers.handoffReady && base.phase !== 'COMPACTING') {
    return done(onHandoffReady(base, markers.handoffReady.path, e.nowMs, cfg))
  }
  if (base.phase === 'COMPACTING') return done({ state: base, effects: [] })

  // 5.
  const notNowAllowed =
    base.mode !== 'forced' && (base.phase === 'ASKING' || base.phase === 'WATCH' || base.phase === 'BACKOFF')
  if (markers.notNow && notNowAllowed) {
    return done(settle(base, 'BACKOFF', { nowMs: e.nowMs, effects: [{ type: 'toast', text: `Not now: ${markers.notNow.reason}` }] }))
  }

  // 6.
  switch (base.phase) {
    case 'ASKING':
      return done(onAskingNoMarker(base, e.nowMs, cfg))
    case 'BACKOFF':
      return done(onBackoffTurn(base, e.tokens, e.nowMs, cfg))
    case 'WATCH':
      // No token count (fresh or just compacted): skip the token gate only.
      if (e.tokens === undefined) return done({ state: base, effects: [] })
      return done(onWatchTurn(base, e.tokens, cfg))
    default:
      return done({ state: base, effects: [] })
  }
}

function onHandoffReady(state: State, path: string, nowMs: number, cfg: Config): Result {
  if (!isHandoffPath(path)) {
    // R8: in forced mode, once an ask is out, a bad path is a failed attempt (spec 8).
    if (state.mode === 'forced' && state.phase === 'ASKING') return forcedFailure(state, cfg, nowMs)
    return settle(state, 'BACKOFF', {
      nowMs,
      effects: [{ type: 'toast', text: `Handoff path rejected, not an auto-compact handoff file: ${path}` }],
    })
  }
  const effects: Effect[] = []
  if (state.phase === 'COUNTDOWN') effects.push({ type: 'cancelTimers' })
  // From ASKING the compacting banner is already up (countdown.done put it there).
  if (state.phase !== 'ASKING') effects.push({ type: 'banner', text: BANNER_COMPACTING })
  effects.push({ type: 'verifyHandoff', path })
  return {
    state: {
      ...state,
      phase: 'COMPACTING',
      compact: 'verifying',
      askPending: false,
      rejections: 0,
      mode: state.mode ?? 'normal',
      noMarkerTurns: 0,
      backoff: null,
      // Entry 18: with an ask out, the file must be newer than the ask; with none (the skill was run by
      // hand), newer than the start of the turn that ran it. No turn start seen: null, and the check fails.
      runStartMs: state.phase === 'ASKING' ? state.runStartMs : state.turnStartMs,
      // Remembered even if its check then fails: the forced fallback re-checks it (entry 18).
      runHandoffPath: path,
    },
    effects,
  }
}

// Entry 23: while PAUSED, a reminder that auto-compact is off as the context grows. The step a reading reaches is
// the soft threshold below hard, else the hard threshold plus whole PAUSED_TOAST_STEP_TOKENS past it. One toast
// when that step is above the last one toasted in this pause, so a jump past several steps gives one, for the
// highest. A reading below soft re-arms (a compaction, /compact or /clear made while paused); one between soft
// and hard does not, so a context hovering at hard toasts once. No count: nothing.
function onPausedTurn(state: State, tokens: number | undefined, cfg: Config): Result {
  if (tokens === undefined) return { state, effects: [] }
  if (tokens < cfg.softThreshold) {
    return { state: state.pausedToastStep === 0 ? state : { ...state, pausedToastStep: 0 }, effects: [] }
  }
  const step = tokens < cfg.hardThreshold
    ? cfg.softThreshold
    : cfg.hardThreshold + PAUSED_TOAST_STEP_TOKENS * Math.floor((tokens - cfg.hardThreshold) / PAUSED_TOAST_STEP_TOKENS)
  if (step <= state.pausedToastStep) return { state, effects: [] }
  return {
    state: { ...state, pausedToastStep: step },
    effects: [{ type: 'toast', text: pausedReminder(tokens, step, cfg.softThreshold, cfg.hardThreshold) }],
  }
}

function onAskingNoMarker(state: State, nowMs: number, cfg: Config): Result {
  const noMarkerTurns = state.noMarkerTurns + 1
  if (noMarkerTurns < 2) return { state: { ...state, noMarkerTurns }, effects: [] }
  if (state.mode === 'forced') return forcedFailure(state, cfg, nowMs)
  return settle(state, 'BACKOFF', {
    nowMs,
    effects: [{ type: 'log', text: 'auto-compact: no marker after 2 turn ends; treated as not-now' }],
  })
}

function onBackoffTurn(state: State, tokens: number | undefined, nowMs: number, cfg: Config): Result {
  const b = state.backoff ?? { sinceMs: nowMs, turns: 0 }
  const turns = b.turns + 1
  const next: State = { ...state, backoff: { sinceMs: b.sinceMs, turns } }
  if (tokens === undefined) return { state: next, effects: [] }
  // The hard threshold overrides backoff (spec 6.2).
  if (tokens >= cfg.hardThreshold) return startCountdown(next, 'forced', tokens, cfg)
  const due = turns >= cfg.retryTurns || nowMs - b.sinceMs >= cfg.retryMinutes * 60_000
  if (tokens >= cfg.softThreshold && due) return startCountdown(next, 'normal', tokens, cfg)
  return { state: next, effects: [] }
}

function onWatchTurn(state: State, tokens: number, cfg: Config): Result {
  // Loop guard (WATCH only): the first main-agent answer reading sets the
  // baseline and never asks; after that, ask only once tokens have grown by
  // LOOP_GUARD_TOKENS over the baseline.
  if (state.guard) {
    if (state.guard.baseline === null) {
      return { state: { ...state, guard: { baseline: tokens } }, effects: [] }
    }
    if (tokens < state.guard.baseline + LOOP_GUARD_TOKENS) {
      return { state, effects: [] }
    }
  }

  if (tokens < cfg.softThreshold) return { state, effects: [] }

  const mode: Mode = tokens >= cfg.hardThreshold ? 'forced' : 'normal'
  return startCountdown(state, mode, tokens, cfg)
}

function startCountdown(state: State, mode: Mode, tokens: number, cfg: Config): Result {
  return {
    state: { ...state, phase: 'COUNTDOWN', mode, guard: null, backoff: null, tokensAtAsk: tokens, runStartMs: null },
    effects: [
      { type: 'banner', text: bannerCountdown(cfg.countdownSeconds) },
      { type: 'startCountdown', ms: cfg.countdownSeconds * 1000 },
    ],
  }
}

type SettleTarget = 'WATCH' | 'BACKOFF' | 'PAUSED'
type SettleOpts = {
  nowMs?: number          // BACKOFF's start time
  effects?: Effect[]      // the case's own toast, log or reply, after the lead effects
  clearUi?: boolean       // always lead with cancelTimers and banner null (handler.error, pause, reset)
  compacted?: boolean     // a compaction succeeded: re-arm the loop guard
  restoreHeld?: boolean   // the held prompts go back in the prompt box, not out as a message (entry 24)
}

// The one place a run ends (R10, R11): compaction success or skip, a not-now, the second
// marker-less turn, a bad path, a failed check, a handler error, pause and reset.
// - The effective target is PAUSED when returnToPaused is set (spec 4.16); the flag is cleared.
// - It clears the run: mode, focus, askAttempts, noMarkerTurns, compact, rejections, tokensAtAsk,
//   runStartMs, fallbackCheck and runHandoffPath. `failures` and `compactFailures` survive.
// - BACKOFF starts a backoff at nowMs; WATCH and PAUSED clear it.
// - Lead effects: cancelTimers when leaving COUNTDOWN, banner null when leaving ASKING, COUNTDOWN or
//   COMPACTING (both always with clearUi), then the case's own effects.
// - Last, the held prompts are released (decision 35), then the wake if one is due (entry 22); reset discards
//   both before it settles.
function settle(state: State, target: SettleTarget, opts: SettleOpts = {}): Result {
  const phase: Phase = state.returnToPaused ? 'PAUSED' : target
  const lead: Effect[] = []
  if (opts.clearUi || state.phase === 'COUNTDOWN') lead.push({ type: 'cancelTimers' })
  if (opts.clearUi || state.phase === 'ASKING' || state.phase === 'COUNTDOWN' || state.phase === 'COMPACTING') {
    lead.push({ type: 'banner', text: null })
  }
  const next: State = {
    ...withoutFocus(state),
    phase,
    mode: null,
    askAttempts: 0,
    askPending: false,
    noMarkerTurns: 0,
    compact: 'idle',
    rejections: 0,
    tokensAtAsk: null,
    returnToPaused: false,
    runStartMs: null,
    fallbackCheck: false,
    runHandoffPath: null,
    backoff: phase === 'BACKOFF' ? { sinceMs: opts.nowMs ?? 0, turns: 0 } : null,
  }
  if (opts.compacted) next.guard = { baseline: null }
  return release({ state: next, effects: [...lead, ...(opts.effects ?? [])] }, opts.restoreHeld === true)
}

// Entry 25: the delivery's line joins the list, in arrival order; a line already there is not added again
// (the host has been seen delivering one report three times).
function appendMissed(list: readonly string[], line: string): string[] {
  return list.includes(line) ? [...list] : [...list, line]
}

// Entry 25: the arrival-order union — `first`'s lines, then `second`'s lines not already there.
function mergeMissed(first: readonly string[], second: readonly string[]): string[] {
  const merged = [...first]
  for (const line of second) if (!merged.includes(line)) merged.push(line)
  return merged
}

// Decision 35: the held prompts, if any, go out as one message (blank line between, in order) after
// the result's own effects, and the list is cleared. Not when the result sends the forced re-ask:
// then they wait through it, and go out when the run ends, together with anything typed over the
// second ask turn or in its wait (docs/deviations.md entry 24). `restoreHeld` (settle opts) emits a
// restoreHeld effect instead: after a Stop the host refuses even asUser submits, so the adapter puts
// the text back in the prompt box (entry 24).
// Entry 22: then the wake, if a message was delivered into the ask turn, once nothing else will start a turn for it:
// the ask turn is over (a later delivery into it would need a second wake), the run is neither compacting (a turn
// would block the compact call; the run's end releases it) nor counting down (the wake's turn start would cancel
// the countdown, decision 41; the run's ask turn end or its end releases it), the result sends no ask (the forced
// re-ask starts a turn itself; a delivery into that second ask turn joins a wake still pending, so one wake covers
// both, but gets a wake of its own if the first already went out at the first ask turn's end), and
// no refusal holds it (`wakeHold`, onTurnComplete). After the replay, so the user's own words come first and the
// wake's turn sees them. Each wake gets the next id. One wake covers every message that arrived before it went out.
function release(r: Result, restoreHeld = false): Result {
  let { state, effects } = r
  const reasking = effects.some(x => x.type === 'submitAsk')
  if (state.held.length > 0 && !reasking) {
    effects = [...effects, { type: restoreHeld ? 'restoreHeld' : 'submitUser', text: state.held.join('\n\n') }]
    state = { ...state, held: [] }
  }
  const due = state.wake && !state.wakeHold && state.askTurnId === null && state.phase !== 'COMPACTING' &&
    state.phase !== 'COUNTDOWN' && !reasking
  if (due) {
    const id = state.wakeSeq + 1
    effects = [...effects, { type: 'submitWake', id, missed: state.missed }]
    state = { ...state, wake: false, wakeSeq: id, wakeOut: true, wakeMissed: state.missed, missed: [] }
  }
  return state === r.state ? r : { state, effects }
}

// The first 60 characters (code points) of a held prompt, for its toasts (the adapter's too).
export function first60(text: string): string {
  return Array.from(text).slice(0, 60).join('')
}

function withoutFocus(state: State): State {
  const next = { ...state }
  delete next.focus
  return next
}

function askEffect(mode: Mode, focus: string | undefined, tokens: number | null, attempt: 1 | 2): Effect {
  return focus !== undefined
    ? { type: 'submitAsk', mode, focus, tokens, attempt }
    : { type: 'submitAsk', mode, tokens, attempt }
}

// A failed forced attempt (spec 8): a failed handoff check, a bad HANDOFF-READY path, or the second
// marker-less turn end. The first failure re-asks (attempt 2; the compacting banner is still up; the
// run's start, runStartMs, is kept). The second is the forced fallback (docs/deviations.md entry 18):
// a known handoff path is checked again by the same rule, so the run compacts only on a file written
// during this run (the model wrote it but botched the marker). The path a HANDOFF-READY named in this
// run comes first (the newest), then the last one that passed a check. With neither the run ends at
// once (fallbackFailed). The re-ask keeps the held prompts held (decision 35; docs/deviations.md
// entry 24): they wait through the second ask and go out when the run ends, together with anything
// typed over that ask turn or in its wait; the fallback's check keeps them held too (step verifying).
// `cfg` is unused today; it is kept in the signature the brief specifies.
function forcedFailure(state: State, _cfg: Config, nowMs: number): Result {
  if (state.askAttempts < 2) {
    return {
      state: { ...state, phase: 'ASKING', askAttempts: 2, askPending: true, noMarkerTurns: 0, compact: 'idle' },
      effects: [askEffect('forced', state.focus, state.tokensAtAsk, 2)],
    }
  }
  const path = state.runHandoffPath ?? state.lastGoodHandoff
  if (path !== null) {
    return {
      state: { ...state, phase: 'COMPACTING', compact: 'verifying', askPending: false, fallbackCheck: true, rejections: 0, noMarkerTurns: 0 },
      effects: [{ type: 'verifyHandoff', path }],
    }
  }
  return fallbackFailed(state, 'no handoff file is known for this session', nowMs)
}

// The forced fallback found no handoff written during this run: the run ends with no compaction, and
// never loops back into forcedFailure. It counts as a failed compaction run (docs/deviations.md entry 19):
// the third in a row (with runs whose compaction was rejected 3 times) pauses, as /auto-compact:pause
// does. Held at 3, as in onCompactResult.
function fallbackFailed(state: State, why: string, nowMs: number): Result {
  const compactFailures = Math.min(state.compactFailures + 1, 3)
  const counted: State = { ...state, compactFailures }
  if (compactFailures >= 3) {
    return settle({ ...counted, pauseCause: 'the forced handoff failed in 3 runs in a row' }, 'PAUSED', {
      clearUi: true,
      effects: [{
        type: 'toast',
        text: `Auto-compact paused: the forced handoff failed in 3 runs in a row (${why}). Run /auto-compact:pause to resume.`,
      }],
    })
  }
  return settle(counted, 'BACKOFF', {
    nowMs,
    effects: [{ type: 'toast', text: `Forced handoff failed twice; not compacting: ${why}` }],
  })
}

function onCountdownDone(state: State, nowMs: number): Result {
  if (state.phase !== 'COUNTDOWN') return { state, effects: [] }
  const mode: Mode = state.mode ?? 'normal'
  const askAttempts = mode === 'forced' ? Math.min(state.askAttempts + 1, 2) : state.askAttempts
  // A forced countdown normally starts with askAttempts 0, so this is attempt 1; the forced re-ask
  // itself is sent by forcedFailure without a countdown.
  const attempt: 1 | 2 = mode === 'forced' && askAttempts >= 2 ? 2 : 1
  // The run starts with its first ask (docs/deviations.md entry 18).
  const runStartMs = attempt === 1 || state.runStartMs === null ? nowMs : state.runStartMs
  return {
    state: { ...state, phase: 'ASKING', mode, askAttempts, askPending: true, noMarkerTurns: 0, runStartMs },
    effects: [{ type: 'banner', text: BANNER_COMPACTING }, askEffect(mode, state.focus, state.tokensAtAsk, attempt)],
  }
}

// Extended hold (docs/deviations.md): the compact call is about to be made; the hold ends.
function onCompactCalled(state: State): Result {
  if (state.phase !== 'COMPACTING' || state.compact !== 'scheduled') return { state, effects: [] }
  return { state: { ...state, compact: 'calling' }, effects: [] }
}

// The check passes on a non-empty file modified at or after the run's start (docs/deviations.md
// entry 18); with no start or no mtimeMs it fails. A failure in the forced fallback's own check ends the
// run (fallbackFailed); otherwise forced mode counts a failed attempt, and normal mode backs off.
function onHandoffCheck(state: State, e: Extract<Event, { type: 'handoff.check' }>, cfg: Config): Result {
  if (state.phase !== 'COMPACTING' || state.compact !== 'verifying') return { state, effects: [] }
  const fresh = e.mtimeMs !== undefined && state.runStartMs !== null && e.mtimeMs >= state.runStartMs
  const problem = !e.ok ? 'missing or empty' : !fresh ? 'not written during this run' : null
  if (problem !== null) {
    if (state.fallbackCheck) return fallbackFailed(state, `handoff file ${problem}: ${e.path}`, e.nowMs)
    if (state.mode === 'forced') return forcedFailure(state, cfg, e.nowMs)
    return settle(state, 'BACKOFF', {
      nowMs: e.nowMs,
      effects: [{ type: 'toast', text: `Handoff file ${problem}: ${e.path}` }],
    })
  }
  const lead: Effect[] = state.fallbackCheck
    ? [{ type: 'toast', text: `Forced handoff failed twice; compacting with the handoff written during this run: ${e.path}` }]
    : []
  return {
    state: { ...state, compact: 'scheduled', lastGoodHandoff: e.path },
    effects: [
      ...lead,
      { type: 'rememberHandoff', path: e.path },
      { type: 'scheduleCompact', delayMs: COMPACT_DELAY_MS },
    ],
  }
}

const trimmedLines = (text: string): string[] => text.split(/\r?\n/).map(line => line.trimEnd())

// The plugin's own ask: the ask tag on one of the first 3 lines (the host may put "The auto-compact
// plugin sent a message:" first).
function isOwnAsk(text: string): boolean {
  return trimmedLines(text).slice(0, 3).some(line => line.startsWith(ASK_TAG))
}

// A plugin's message, not Alden's: our own ask, or a first line the host writes for a plugin's
// message ("The auto-compact plugin sent a message:").
function isPluginMessage(text: string): boolean {
  return isOwnAsk(text) || /^The .+ plugin sent a message:$/.test(trimmedLines(text)[0] ?? '')
}

// Decision 41: a main-agent turn that starts while the countdown runs cancels it, whatever started
// the turn (Alden's message, a background task's notification, another plugin's message). The run
// ends back in WATCH through settle (cancelTimers and banner null lead), so the next turn end is
// evaluated afresh by onWatchTurn. The countdown's own start already cleared the loop guard and the
// backoff, so a countdown that began from BACKOFF asks again at the next turn end above soft.
// The cancel comes first and the duties below run on the settled state, so a cancel never swallows
// them: the ask's turn id is still recorded if the ask started in COUNTDOWN (it cannot today:
// countdown.done moves to ASKING before the ask is sent), and Alden's message still clears the memory
// band (its memoryBand effect comes after settle's lead effects). A subagent's turn changes nothing.
// The ask's turn start records its turn id (decision 35). Alden's next message clears the memory band
// (spec 4.15); a plugin's message (our own ask included) does not. A replayed held prompt is sent
// as Alden's own (asUser), so it arrives bare and counts as his message.
// Every main-agent turn start records its time, turnStartMs: a handoff run by hand in that turn is
// checked against it (docs/deviations.md entry 18).
function onTurnStart(state: State, e: Extract<Event, { type: 'turn.start' }>): Result {
  if (!e.isMainAgent) return { state, effects: [] }
  const cancelled = state.phase === 'COUNTDOWN' ? settle(state, 'WATCH') : { state, effects: [] as Effect[] }
  const base: State = { ...cancelled.state, turnStartMs: e.nowMs }
  if (isOwnAsk(e.text)) {
    // The ask was delivered: a later refusal is news again (decision 53).
    return { state: { ...base, askTurnId: e.turnId, askPending: false, dropNoticed: false }, effects: cancelled.effects }
  }
  if (isPluginMessage(e.text) || base.memoryNotices.length === 0) return { state: base, effects: cancelled.effects }
  return {
    state: { ...base, memoryNotices: [] },
    effects: [...cancelled.effects, { type: 'memoryBand', notices: [] }],
  }
}

// Decision 35, extended hold (docs/deviations.md): a prompt Alden types at the terminal over the running ask turn, or during the
// wait between the handoff reply and the compact call (steps verifying and scheduled), is held (dropped
// here, replayed when the run ends). A command, attachments, a meta prompt, or any other origin passes;
// so does every prompt at any other time (an idle one has no turnId).
// Entry 22: a prompt that passes into the ask turn and was not typed at the prompt (a background task's notice, a
// subagent's report, another plugin's message) is consumed there unhandled, so it sets `wake`. Not counted: anything
// from the composer (a person is there), a command (it runs in a turn of its own), and this plugin's own prompts.
// Entry 25: the consumed delivery's line (describeDelivery) also joins `missed`, the list the next wake carries.
function onPromptSubmit(state: State, e: Extract<Event, { type: 'prompt.submit' }>): Result {
  // extended hold (docs/deviations.md)
  const plain = e.fromComposer && !e.isCommand && !e.hasAttachments && !e.isMeta
  const overAsk = e.turnId !== undefined && e.turnId === state.askTurnId
  const inWait = state.phase === 'COMPACTING' && (state.compact === 'verifying' || state.compact === 'scheduled')
  const hold = plain && (overAsk || inWait)
  if (!hold) {
    const consumed = overAsk && !e.fromComposer && !e.isCommand && !e.fromSelf
    if (!consumed) return { state, effects: [] }
    // Entry 25: the delivery's line joins the next wake's list, even when a wake is already pending.
    const missed = appendMissed(state.missed, describeDelivery(e.text, e.origin))
    // A new delivery after the last wake went out starts a fresh wake (not a retry).
    return state.wake
      ? { state: { ...state, missed }, effects: [] }
      : { state: { ...state, wake: true, wakeRetry: false, wakeHold: false, missed }, effects: [] }
  }
  return {
    state: { ...state, held: [...state.held, e.text] },
    effects: [{ type: 'holdPrompt' }, { type: 'toast', text: `Held until after compaction: ${first60(e.text)}` }],
  }
}

// Decision 53: the engine refused the ask (`$.prompt.submit` resolved `{ drop }`: a settings hook's
// block, a Stop that stands, a host's limit). Only a drop of the ask still waiting counts: ASKING with
// the ask's turn not started. Anything else (a drop that arrives after a pause, a reset, or the turn
// itself) is stale and changes nothing. The run settles to BACKOFF as after a not-now, so the usual
// retry rules ask again and the hard threshold still forces one; settle also honours returnToPaused,
// clears the banner and clears askAttempts. It is not a handler error (`failures` is untouched) and
// not a failed forced attempt (no forcedFailure, no forced fallback). The log
// line is always written; the toast only for the first drop since an ask was delivered.
function onAskDropped(state: State, e: Extract<Event, { type: 'ask.dropped' }>): Result {
  if (state.phase !== 'ASKING' || state.askTurnId !== null) return { state, effects: [] }
  const effects: Effect[] = [{ type: 'log', text: `auto-compact: ask not sent: ${e.reason}` }]
  if (!state.dropNoticed) effects.push({ type: 'toast', text: `Auto-compact: ask not sent: ${e.reason}` })
  return settle({ ...state, dropNoticed: true }, 'BACKOFF', { nowMs: e.nowMs, effects })
}

// Acts in COMPACTING; in PAUSED (a compaction already in flight when Alden paused) it only toasts.
// A rejection (a turn is running) retries at the next turn end (spec 6.5); the third consecutive
// rejection in one run is a handler failure (R17, spec 8 row 1) and a failed compaction (decision 25):
// the third failed compaction in a row pauses. A success resets that count; a skip leaves it.
function onCompactResult(state: State, e: Extract<Event, { type: 'compact.result' }>): Result {
  if (state.phase !== 'COMPACTING' && state.phase !== 'PAUSED') return { state, effects: [] }
  const r = e.result
  if ('rejected' in r) {
    if (state.phase !== 'COMPACTING') return { state, effects: [] }
    const rejections = state.rejections + 1
    if (rejections >= 3) {
      const message = r.message ?? 'no reason given'
      // Held at 3: a /now run from an auto-pause can fail again without growing the count.
      const compactFailures = Math.min(state.compactFailures + 1, 3)
      if (compactFailures >= 3) {
        // Still a handler failure, so `failures` counts it too; resume resets compactFailures.
        return settle({ ...state, rejections, compactFailures, failures: state.failures + 1, pauseCause: 'compaction failed in 3 runs in a row' }, 'PAUSED', {
          clearUi: true,
          effects: [{ type: 'toast', text: `Auto-compact paused: compaction failed in 3 runs in a row: ${message}` }],
        })
      }
      return onHandlerError({ ...state, rejections, compactFailures }, {
        type: 'handler.error',
        message: `compaction failed 3 times: ${message}`,
      })
    }
    return { state: { ...state, compact: 'rejected', rejections }, effects: [] }
  }
  const toast: Effect =
    'skip' in r
      ? { type: 'toast', text: `Auto-compact skipped: ${r.skip}` }
      : { type: 'toast', text: `Auto-compacted ${r.tokensBefore ?? '?'} -> ${r.tokensAfter ?? '?'}` }
  if (state.phase === 'PAUSED') return { state, effects: [toast] }
  if ('skip' in r) return settle(state, 'BACKOFF', { nowMs: e.nowMs, effects: [toast] })
  return settle({ ...state, failures: 0, compactFailures: 0 }, 'WATCH', { compacted: true, effects: [toast] })
}

// /auto-compact:now (spec 6.7, 4.16): a forced ask with no countdown. It runs from WATCH, BACKOFF
// and PAUSED; from PAUSED the run ends back in PAUSED.
function onNow(state: State, e: Extract<Event, { type: 'command.now' }>): Result {
  if (state.phase === 'COUNTDOWN' || state.phase === 'ASKING' || state.phase === 'COMPACTING') {
    return { state, effects: [{ type: 'reply', text: 'Auto-compact is already running.' }] }
  }
  const fromPaused = state.phase === 'PAUSED'
  const tokens = e.tokens ?? null
  const next: State = {
    ...withoutFocus(state),
    phase: 'ASKING',
    mode: 'forced',
    askAttempts: 1,
    askPending: true,
    noMarkerTurns: 0,
    compact: 'idle',
    tokensAtAsk: tokens,
    backoff: null,
    guard: null,
    returnToPaused: fromPaused,
    runStartMs: e.nowMs,   // the run starts with this ask (docs/deviations.md entry 18)
    fallbackCheck: false,
  }
  if (e.focus !== undefined) next.focus = e.focus
  return {
    state: next,
    effects: [
      { type: 'banner', text: BANNER_COMPACTING },
      askEffect('forced', e.focus, tokens, 1),
      {
        type: 'reply',
        text: fromPaused ? 'Auto-compact started (forced); it stays paused afterwards.' : 'Auto-compact started (forced).',
      },
    ],
  }
}

// /auto-compact:pause toggles PAUSED (spec 6.7). During a run started from PAUSED it only replies
// (held prompts stay held: that run may still compact). Pause and resume release them (decision 35).
// Resume re-arms the paused reminders and clears the cause; the user's pause has none (entry 23).
function onPause(state: State): Result {
  if (state.returnToPaused) {
    return {
      state,
      effects: [{ type: 'reply', text: 'Auto-compact is running a requested compaction and stays paused afterwards.' }],
    }
  }
  if (state.phase === 'PAUSED') {
    // Resuming is a fresh start, so the consecutive-failure counts start again.
    return release({
      state: { ...state, phase: 'WATCH', failures: 0, compactFailures: 0, pausedToastStep: 0, pauseCause: null },
      effects: [{ type: 'reply', text: 'Auto-compact resumed' }],
    })
  }
  return settle({ ...state, pauseCause: null }, 'PAUSED', { clearUi: true, effects: [{ type: 'reply', text: 'Auto-compact paused' }] })
}

// Spec 8: toast, back to WATCH; the third consecutive failure pauses. A paused mod stays paused.
// The pause names the errors as its cause (entry 23), unless the mod was already PAUSED: that pause keeps its own.
function onHandlerError(state: State, e: Extract<Event, { type: 'handler.error' }>): Result {
  const failures = state.failures + 1
  const counted: State = { ...state, failures }
  if (failures >= 3) {
    const pauseCause = state.phase === 'PAUSED' ? state.pauseCause : `after ${failures} errors in a row`
    return settle({ ...counted, pauseCause }, 'PAUSED', {
      clearUi: true,
      effects: [{ type: 'toast', text: `Auto-compact paused after ${failures} consecutive errors: ${e.message}` }],
    })
  }
  const target: SettleTarget = state.phase === 'PAUSED' ? 'PAUSED' : 'WATCH'
  return settle(counted, target, {
    clearUi: true,
    effects: [{ type: 'toast', text: `Auto-compact error: ${e.message}` }],
  })
}

// Back to a fresh state. PAUSED stays PAUSED untouched; a run started from PAUSED returns to PAUSED.
// Held prompts belong to the session that ended: they are discarded, one toast each (decision 35). So is a
// pending wake, silently (entry 22): what it followed up belonged to that session too. `wakeSeq` is kept and
// `wakeOut` cleared, so a refusal of a wake sent before the reset is ignored and a later wake gets a new id.
// The paused reminders are re-armed; a reset that stays or settles PAUSED keeps the pause's cause (entry 23).
function onReset(state: State): Result {
  const discard: Effect[] = state.held.map(text => ({
    type: 'toast',
    text: `Held message discarded (session changed): ${first60(text)}`,
  }))
  const cleared: State = { ...state, askTurnId: null, askPending: false, held: [], dropNoticed: false, wake: false, wakeRetry: false, wakeHold: false, wakeOut: false, missed: [], wakeMissed: [], pausedToastStep: 0 }
  if (state.phase === 'PAUSED' && !state.returnToPaused) return { state: cleared, effects: discard }
  const settled = settle(cleared, 'WATCH', { clearUi: true })
  const effects: Effect[] = [...settled.effects]
  if (state.memoryNotices.length > 0) effects.push({ type: 'memoryBand', notices: [] })
  const pauseCause = settled.state.phase === 'PAUSED' ? state.pauseCause : null
  return { state: { ...initialState(), phase: settled.state.phase, wakeSeq: state.wakeSeq, pauseCause }, effects: [...effects, ...discard] }
}

// Entry 22: the host refused wake `e.id` (after a person's Stop it refuses input until they send some). Only the
// latest wake, sent in this session, counts (`wakeSeq`, `wakeOut`); anything else is stale and changes nothing.
// - The first refusal keeps the wake (`wake` true again, `wakeRetry` and `wakeHold` set) for one retry once a
//   main-agent turn ends not aborted (onTurnComplete). A log line only: a "not sent" toast would be wrong for a
//   wake that is about to go again. The list the refused wake carried comes back into `missed` (entry 25).
// - The retry refused too: give up, with the toast and log line of a refused wake (decision 2); the log line
//   carries the count of missed deliveries, never their text (entry 25).
// - A wake already due again (a new delivery since): it becomes the retry, so it also waits for that moment.
function onWakeRefused(state: State, e: Extract<Event, { type: 'wake.refused' }>): Result {
  if (e.id !== state.wakeSeq || !state.wakeOut) return { state, effects: [] }
  if (state.wakeRetry && !state.wake) {
    // Give up. The log line carries the count of missed deliveries, never their text (entry 25).
    return {
      state: { ...state, wakeRetry: false, wakeHold: false, wakeOut: false, wakeMissed: [] },
      effects: [
        { type: 'toast', text: `Auto-compact: wake not sent: ${e.reason}. A message that arrived during the handoff may still need handling.` },
        { type: 'log', text: `auto-compact: wake not sent: ${e.reason} (${state.wakeMissed.length} missed)` },
      ],
    }
  }
  // Entry 25: the refused wake's list comes back into `missed`, ahead of anything that arrived since, so the
  // retry lists everything; `wakeMissed` clears because nothing is out any more.
  return {
    state: { ...state, wake: true, wakeRetry: true, wakeHold: true, wakeOut: false, missed: mergeMissed(state.wakeMissed, state.missed), wakeMissed: [] },
    effects: [{ type: 'log', text: `auto-compact: wake not sent: ${e.reason}; retrying at the end of the next turn` }],
  }
}

// Entry 22: the host took wake `e.id`. That episode is done: the next wake is a fresh one (retried if refused), and
// the debug line stops showing it as out or as a retry. Only the latest wake still awaiting an answer counts.
function onWakeSent(state: State, e: Extract<Event, { type: 'wake.sent' }>): Result {
  if (e.id !== state.wakeSeq || !state.wakeOut) return { state, effects: [] }
  return { state: { ...state, wakeOut: false, wakeRetry: false, wakeMissed: [] }, effects: [] }
}
