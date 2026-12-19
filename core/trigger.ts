// Path-1 trigger state machine for the auto-compact plugin (v1.0.0).
//
// A pure reducer over the auto-compact trigger lifecycle: hook events (turn end,
// countdown done, safety-check verdict, compaction command result, pause toggle,
// session reset) go in, and the next trigger state plus the list of effects the
// host must perform come out (start/cancel the countdown timer, run the safety
// check, invoke the compact command, show a banner or toast, append debug-log
// lines). No imports, no host globals: every transition is a pure function of
// (state, event, config), and the input state is never mutated or aliased into
// the returned state.
//
// Lifecycle at a glance:
//   idle --turn.complete at/above soft--> countdown --countdown.done-->
//     below hard: checking --check.result safe--> compacting
//     at/above hard: compacting (safety check skipped)
//   compacting --command.finished--> idle (failures counted; 3 in a row self-pause)
//   compacted --compact.completed--> counters cleared, loop guard re-armed.
//
// The loop guard breaks compaction loops: after every successful compaction it
// arms, the next turn end only sets a baseline, and further turn ends are held
// until the session grows loopGuardTokens past that baseline, so a session that
// keeps regrowing compacts again only after meaningful new work.

export interface TriggerConfig {
  softThreshold: number
  hardThreshold: number
  retryTurns: number
  retryMinutes: number
  countdownSeconds: number
  loopGuardTokens: number
  // The slash command that resumes a paused trigger, as shown to the user in the self-pause
  // notice (with its leading slash). Set by the host adapter; not a user option.
  resumeCommand: string
}

// The numeric options (the ones normalizeConfig reads from the user's options).
type NumericConfigKey = Exclude<keyof TriggerConfig, 'resumeCommand'>

export const DEFAULT_CONFIG: TriggerConfig = {
  softThreshold: 200_000,
  hardThreshold: 350_000,
  retryTurns: 3,
  retryMinutes: 5,
  countdownSeconds: 20,
  loopGuardTokens: 50_000,
  resumeCommand: '/auto-compact:pause',
}

export type TriggerPhase = 'idle' | 'countdown' | 'checking' | 'compacting'

export interface TriggerState {
  phase: TriggerPhase
  paused: boolean
  pauseReason: 'user' | 'failures' | null
  backoff: { turnsLeft: number; untilMs: number } | null
  loopGuard: { armed: boolean; baseline: number | null }
  retryWithoutCountdown: boolean
  consecutiveFailures: number
  lastTokens: number | null
  countdownGen: number
  checkGen: number
}

export type TriggerEvent =
  | { type: 'turn.complete'; isMainAgent: boolean; tokens: number | undefined; nowMs: number }
  | { type: 'turn.start'; isMainAgent: boolean }
  | { type: 'countdown.done'; gen: number; nowMs: number }
  | { type: 'check.result'; gen: number; outcome: 'safe' | 'not-now' | 'no-answer'; reason?: string; nowMs: number }
  | { type: 'compact.completed' }
  | { type: 'command.finished'; compacted: boolean; refused: boolean; aborted?: boolean; detail?: string }
  | { type: 'pause.toggle' }
  | { type: 'session.reset' }

export type TriggerEffect =
  | { type: 'startCountdown'; seconds: number; gen: number; tokens: number; isHard: boolean }
  | { type: 'cancelCountdown' }
  | { type: 'startCheck'; gen: number }
  | { type: 'abortCheck' }
  | { type: 'runCompact' }
  | { type: 'setBanner'; text: string | null }
  | { type: 'toast'; text: string }
  | {
      type: 'logState'
      from: TriggerPhase
      to: TriggerPhase
      event: string
      tokens: number | null
      backoffTurns: number | null
    }
  | {
      type: 'logLoopGuard'
      action: 'baseline' | 'held'
      tokens: number
      baseline: number
      loopGuardTokens: number
    }

// Internal alias for one reducer step result.
type Step = { state: TriggerState; effects: TriggerEffect[] }

// Consecutive compaction-command failures that self-pause the trigger.
const SELF_PAUSE_FAILURES = 3

// Per-field minimum accepted by normalizeConfig (countdownSeconds allows 0).
const CONFIG_MINIMA: { readonly [K in NumericConfigKey]: number } = {
  softThreshold: 1,
  hardThreshold: 1,
  retryTurns: 1,
  retryMinutes: 1,
  countdownSeconds: 0,
  loopGuardTokens: 1,
}

export function normalizeConfig(raw: Readonly<Record<string, unknown>> | undefined): TriggerConfig {
  const config: TriggerConfig = { ...DEFAULT_CONFIG }
  if (raw === undefined) return config
  for (const key of Object.keys(CONFIG_MINIMA) as NumericConfigKey[]) {
    const value: unknown = raw[key]
    if (typeof value === 'number' && Number.isFinite(value) && value >= CONFIG_MINIMA[key]) {
      config[key] = value
    }
  }
  return config
}

export function createInitialState(): TriggerState {
  return {
    phase: 'idle',
    paused: false,
    pauseReason: null,
    backoff: null,
    loopGuard: { armed: false, baseline: null },
    retryWithoutCountdown: false,
    consecutiveFailures: 0,
    lastTokens: null,
    countdownGen: 0,
    checkGen: 0,
  }
}

// A strict no-op: the input state is returned as-is (never mutated, never copied
// through). Only events that actually change the state build new objects.
const noOp = (state: TriggerState): Step => ({ state, effects: [] })

// A new state object whose nested mutable objects are copies, so the result never
// aliases the input's backoff/loopGuard objects (and a caller mutating the result
// can never reach back into the input).
const derived = (state: TriggerState): TriggerState => ({
  ...state,
  backoff: state.backoff === null ? null : { ...state.backoff },
  loopGuard: { ...state.loopGuard },
})

const logState = (
  from: TriggerPhase,
  to: TriggerPhase,
  event: string,
  tokens: number | null,
  backoffTurns: number | null,
): TriggerEffect => ({ type: 'logState', from, to, event, tokens, backoffTurns })

const logLoopGuard = (
  action: 'baseline' | 'held',
  tokens: number,
  baseline: number,
  config: TriggerConfig,
): TriggerEffect => ({
  type: 'logLoopGuard',
  action,
  tokens,
  baseline,
  loopGuardTokens: config.loopGuardTokens,
})

// Token counts are shown in thousands ("312k"), in the countdown banner and the
// post-compaction notice alike.
export const tokensInK = (tokens: number): number => Math.round(tokens / 1000)

const countdownBanner = (tokens: number, seconds: number): string =>
  `auto-compact: ${tokensInK(tokens)}k tokens — compacting in ${seconds}s (/auto-compact:pause to pause)`

// Enters the compacting phase: runs the compaction command and clears the banner.
const enterCompacting = (state: TriggerState, tokens: number | null, cause: string): Step => ({
  state: { ...derived(state), phase: 'compacting', backoff: null },
  effects: [
    { type: 'runCompact' },
    { type: 'setBanner', text: null },
    logState(state.phase, 'compacting', cause, tokens, null),
  ],
})

// Enters the checking phase under a fresh check generation.
const enterChecking = (state: TriggerState, tokens: number | null, cause: string): Step => {
  const gen = state.checkGen + 1
  return {
    state: { ...derived(state), phase: 'checking', checkGen: gen, backoff: null },
    effects: [
      { type: 'startCheck', gen },
      { type: 'setBanner', text: null },
      logState(state.phase, 'checking', cause, tokens, null),
    ],
  }
}

export function stepTrigger(
  state: TriggerState,
  event: TriggerEvent,
  config: TriggerConfig,
): { state: TriggerState; effects: TriggerEffect[] } {
  switch (event.type) {
    case 'turn.complete': {
      // Only the main agent's turn ends drive the trigger, and only with a
      // finite token count: missing or non-finite counts are a strict no-op
      // (no threshold check, no backoff decrement, no loop-guard baseline).
      if (!event.isMainAgent) return noOp(state)
      const tokens = event.tokens
      if (typeof tokens !== 'number' || !Number.isFinite(tokens)) return noOp(state)
      // While paused or already busy (countdown/checking/compacting), do not double-trigger.
      if (state.paused || state.phase !== 'idle') return noOp(state)

      // Working copy for every branch below: fresh nested objects, token count
      // recorded. Mutating it here is safe; it is never the caller's object.
      const base: TriggerState = { ...derived(state), lastTokens: tokens }

      // Loop guard: after a compaction, hold until the session grows
      // meaningfully past the post-compaction baseline. The hold applies at
      // both the soft and the hard threshold.
      if (state.loopGuard.armed) {
        const baseline = state.loopGuard.baseline
        if (baseline === null) {
          // First turn end after a compaction: set the baseline, never trigger.
          return {
            state: { ...base, loopGuard: { armed: true, baseline: tokens } },
            effects: [logLoopGuard('baseline', tokens, tokens, config)],
          }
        }
        if (tokens < baseline + config.loopGuardTokens) {
          return {
            state: base,
            effects: [logLoopGuard('held', tokens, baseline, config)],
          }
        }
        // Grown enough: disarm, and evaluate thresholds on this same turn end.
        base.loopGuard = { armed: false, baseline: null }
      }

      // After a failed compaction command: retry on the next qualifying turn
      // end without countdown or safety check.
      if (state.retryWithoutCountdown && tokens >= config.softThreshold) {
        const step = enterCompacting(base, tokens, 'turn.complete')
        return { state: { ...step.state, retryWithoutCountdown: false }, effects: step.effects }
      }

      // Backoff: below the hard threshold, a not-now verdict holds the trigger
      // for retryTurns turn ends or retryMinutes, whichever comes first. The
      // hard threshold always overrides an active backoff.
      let backoffExpired = false
      if (state.backoff !== null && tokens < config.hardThreshold) {
        if (event.nowMs < state.backoff.untilMs && state.backoff.turnsLeft > 1) {
          // Hold: count this turn end down and stay idle.
          return {
            state: {
              ...base,
              backoff: { turnsLeft: state.backoff.turnsLeft - 1, untilMs: state.backoff.untilMs },
            },
            effects: [],
          }
        }
        backoffExpired = true
      }

      if (tokens >= config.softThreshold) {
        const isHard = tokens >= config.hardThreshold
        if (config.countdownSeconds === 0) {
          // No countdown configured: skip straight to the check, or to
          // compaction when already at the hard threshold.
          return isHard
            ? enterCompacting(base, tokens, 'turn.complete')
            : enterChecking(base, tokens, 'turn.complete')
        }
        const gen = state.countdownGen + 1
        return {
          state: { ...base, phase: 'countdown', countdownGen: gen, backoff: null },
          effects: [
            { type: 'startCountdown', seconds: config.countdownSeconds, gen, tokens, isHard },
            { type: 'setBanner', text: countdownBanner(tokens, config.countdownSeconds) },
            logState(state.phase, 'countdown', 'turn.complete', tokens, null),
          ],
        }
      }

      // Below the soft threshold: stay idle; clear any expired backoff or stale retry flag.
      if (backoffExpired) base.backoff = null
      if (base.retryWithoutCountdown) base.retryWithoutCountdown = false
      return { state: base, effects: [] }
    }

    case 'turn.start': {
      if (!event.isMainAgent) return noOp(state)
      // A new main turn supersedes any pending countdown or safety check.
      if (state.phase === 'countdown') {
        return {
          state: { ...derived(state), phase: 'idle' },
          effects: [
            { type: 'cancelCountdown' },
            { type: 'setBanner', text: null },
            logState('countdown', 'idle', 'turn.start', state.lastTokens, null),
          ],
        }
      }
      if (state.phase === 'checking') {
        return {
          state: { ...derived(state), phase: 'idle' },
          effects: [
            { type: 'abortCheck' },
            { type: 'setBanner', text: null },
            logState('checking', 'idle', 'turn.start', state.lastTokens, null),
          ],
        }
      }
      return noOp(state)
    }

    case 'countdown.done': {
      // Stale timers (wrong generation) and out-of-phase events do nothing.
      if (state.phase !== 'countdown' || event.gen !== state.countdownGen) return noOp(state)
      const tokens = state.lastTokens
      if (tokens === null || tokens < config.softThreshold) {
        // Defensive: nothing left to do (e.g. the token count is no longer known).
        return {
          state: { ...derived(state), phase: 'idle' },
          effects: [
            { type: 'cancelCountdown' },
            { type: 'setBanner', text: null },
            logState('countdown', 'idle', 'countdown.done', tokens, null),
          ],
        }
      }
      if (tokens >= config.hardThreshold) {
        // At the hard threshold the safety check is skipped.
        return enterCompacting(state, tokens, 'countdown.done')
      }
      return enterChecking(state, tokens, 'countdown.done')
    }

    case 'check.result': {
      // Stale verdicts (wrong generation) and out-of-phase verdicts do nothing.
      if (state.phase !== 'checking' || event.gen !== state.checkGen) return noOp(state)
      if (event.outcome === 'safe') {
        return enterCompacting(state, state.lastTokens, 'check.result')
      }
      // not-now / no-answer: back off for retryTurns turns or retryMinutes.
      const backoff = { turnsLeft: config.retryTurns, untilMs: event.nowMs + config.retryMinutes * 60_000 }
      return {
        state: { ...derived(state), phase: 'idle', backoff },
        effects: [logState('checking', 'idle', 'check.result', state.lastTokens, backoff.turnsLeft)],
      }
    }

    case 'compact.completed': {
      // A compaction finished (or the session compacted out of band): pending
      // work is cancelled, counters are cleared, the loop guard is re-armed.
      // The pause state is deliberately untouched.
      const effects: TriggerEffect[] = []
      if (state.phase === 'countdown') effects.push({ type: 'cancelCountdown' })
      if (state.phase === 'checking') effects.push({ type: 'abortCheck' })
      effects.push({ type: 'setBanner', text: null })
      if (state.phase !== 'idle') {
        effects.push(logState(state.phase, 'idle', 'compact.completed', state.lastTokens, null))
      }
      return {
        state: {
          ...state,
          phase: 'idle',
          backoff: null,
          consecutiveFailures: 0,
          retryWithoutCountdown: false,
          loopGuard: { armed: true, baseline: null },
        },
        effects,
      }
    }

    case 'command.finished': {
      // A successful compaction is reported through compact.completed; this
      // event carries external aborts (plain cancel) and failures.
      if (event.compacted) return noOp(state)
      if (event.aborted) {
        const effects: TriggerEffect[] = []
        if (state.phase !== 'idle') {
          effects.push(logState(state.phase, 'idle', 'command.finished', state.lastTokens, null))
        }
        return {
          state: {
            ...derived(state),
            phase: 'idle',
            retryWithoutCountdown: false,
          },
          effects,
        }
      }
      const failures = state.consecutiveFailures + 1
      const effects: TriggerEffect[] = []
      if (state.phase !== 'idle') {
        effects.push(logState(state.phase, 'idle', 'command.finished', state.lastTokens, null))
      }
      if (failures >= SELF_PAUSE_FAILURES) {
        effects.push({
          type: 'toast',
          text: `auto-compact: paused after ${failures} compaction failures (${config.resumeCommand} to resume)`,
        })
        return {
          state: {
            ...derived(state),
            phase: 'idle',
            consecutiveFailures: failures,
            paused: true,
            pauseReason: 'failures',
            retryWithoutCountdown: false,
          },
          effects,
        }
      }
      return {
        state: {
          ...derived(state),
          phase: 'idle',
          consecutiveFailures: failures,
          retryWithoutCountdown: true,
        },
        effects,
      }
    }

    case 'pause.toggle': {
      if (state.paused) {
        // Resume. Resuming from a failure self-pause also clears the count, and
        // any stale retry flag is cleared so re-arm uses the normal countdown.
        return {
          state: {
            ...derived(state),
            paused: false,
            pauseReason: null,
            consecutiveFailures: state.pauseReason === 'failures' ? 0 : state.consecutiveFailures,
            retryWithoutCountdown: false,
          },
          effects: [],
        }
      }
      // Pausing cancels any pending countdown or check and clears any pending retry
      // flag. An in-flight compaction runs to completion; compact.completed still
      // honors the pause.
      if (state.phase === 'countdown') {
        return {
          state: {
            ...derived(state),
            phase: 'idle',
            paused: true,
            pauseReason: 'user',
            retryWithoutCountdown: false,
          },
          effects: [
            { type: 'cancelCountdown' },
            { type: 'setBanner', text: null },
            logState('countdown', 'idle', 'pause.toggle', state.lastTokens, null),
          ],
        }
      }
      if (state.phase === 'checking') {
        return {
          state: {
            ...derived(state),
            phase: 'idle',
            paused: true,
            pauseReason: 'user',
            retryWithoutCountdown: false,
          },
          effects: [
            { type: 'abortCheck' },
            { type: 'setBanner', text: null },
            logState('checking', 'idle', 'pause.toggle', state.lastTokens, null),
          ],
        }
      }
      return {
        state: {
          ...derived(state),
          paused: true,
          pauseReason: 'user',
          retryWithoutCountdown: false,
        },
        effects: [],
      }
    }

    case 'session.reset': {
      // /clear or resume: everything is rebuilt from scratch, pause included.
      const effects: TriggerEffect[] = []
      if (state.phase === 'countdown') effects.push({ type: 'cancelCountdown' })
      if (state.phase === 'checking') effects.push({ type: 'abortCheck' })
      effects.push({ type: 'setBanner', text: null })
      if (state.phase !== 'idle') {
        effects.push(logState(state.phase, 'idle', 'session.reset', state.lastTokens, null))
      }
      return { state: createInitialState(), effects }
    }
  }
}
