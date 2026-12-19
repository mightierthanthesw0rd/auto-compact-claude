// Task 3a (tests-first): tests for core/trigger.ts against the locked API contract.
// Written before the module exists; every assertion here is part of the contract the
// implementation must satisfy. The module does not exist yet, so these tests fail on
// import until implementation lands.

import { describe, expect, test } from 'bun:test'
import { DEFAULT_CONFIG, createInitialState, normalizeConfig, stepTrigger } from '../core/trigger'
import type { TriggerEffect, TriggerPhase, TriggerState } from '../core/trigger'

// A fixed clock base so every nowMs assertion is deterministic.
const T0 = 1_700_000_000_000

// A state factory: createInitialState() with field overrides, so each test can isolate
// the behavior under test (e.g. a disarmed loop guard) without replaying a whole history.
const stateIn = (phase: TriggerPhase, over: Partial<TriggerState> = {}): TriggerState => ({
  ...createInitialState(),
  phase,
  ...over,
})

// States used when testing threshold logic in isolation from the loop guard.
const noLoopGuard = (over: Partial<TriggerState> = {}): TriggerState =>
  stateIn('idle', { loopGuard: { armed: false, baseline: null }, ...over })

// State immediately after a compaction (loop guard armed, awaiting baseline).
const armedLoopGuard = (over: Partial<TriggerState> = {}): TriggerState =>
  stateIn('idle', { loopGuard: { armed: true, baseline: null }, ...over })

// Plain ES2023 deep copy (tsconfig lib is es2023 only, without DOM structuredClone).
const cloneState = (s: TriggerState): TriggerState => JSON.parse(JSON.stringify(s)) as TriggerState

const ofType = <T extends TriggerEffect['type']>(
  effects: TriggerEffect[],
  type: T,
): Extract<TriggerEffect, { type: T }>[] =>
  effects.filter((e): e is Extract<TriggerEffect, { type: T }> => e.type === type)

const hasType = (effects: TriggerEffect[], type: TriggerEffect['type']): boolean =>
  effects.some((e) => e.type === type)

// Returns the first element, failing the test if the array is empty.
const one = <T>(items: readonly T[], what: string): T => {
  expect(items.length).toBeGreaterThanOrEqual(1)
  const v = items[0]
  if (v === undefined) throw new Error(`expected at least one ${what}`)
  return v
}

// "Action" effects are the ones that drive the UI or the compaction machinery.
const ACTION_TYPES: readonly TriggerEffect['type'][] = [
  'startCountdown',
  'cancelCountdown',
  'startCheck',
  'abortCheck',
  'runCompact',
  'setBanner',
  'toast',
]
const actions = (effects: TriggerEffect[]): TriggerEffect[] =>
  effects.filter((e) => ACTION_TYPES.includes(e.type))

// Drives idle -> countdown -> checking with default config and returns the checking
// state plus the gen carried by the emitted startCheck.
const toChecking = (tokens = 210_000): { state: TriggerState; checkGen: number } => {
  const r1 = stepTrigger(noLoopGuard(), { type: 'turn.complete', isMainAgent: true, tokens, nowMs: T0 }, DEFAULT_CONFIG)
  const gen = one(ofType(r1.effects, 'startCountdown'), 'startCountdown').gen
  const r2 = stepTrigger(r1.state, { type: 'countdown.done', gen, nowMs: T0 + 20_000 }, DEFAULT_CONFIG)
  return { state: r2.state, checkGen: one(ofType(r2.effects, 'startCheck'), 'startCheck').gen }
}

describe('DEFAULT_CONFIG', () => {
  test('the locked defaults, exactly', () => {
    expect(DEFAULT_CONFIG).toEqual({
      softThreshold: 200_000,
      hardThreshold: 350_000,
      retryTurns: 3,
      retryMinutes: 5,
      countdownSeconds: 20,
      loopGuardTokens: 50_000,
      resumeCommand: '/auto-compact:pause',
    })
  })
})

describe('createInitialState', () => {
  test('locked initial state: idle, unpaused, no backoff, loop guard disarmed', () => {
    const s = createInitialState()
    expect(s.phase).toBe('idle')
    expect(s.paused).toBe(false)
    expect(s.pauseReason).toBeNull()
    expect(s.backoff).toBeNull()
    expect(s.loopGuard).toEqual({ armed: false, baseline: null })
    expect(s.retryWithoutCountdown).toBe(false)
    expect(s.consecutiveFailures).toBe(0)
    expect(s.lastTokens).toBeNull()
    expect(Number.isInteger(s.countdownGen)).toBe(true)
    expect(s.countdownGen).toBeGreaterThanOrEqual(0)
    expect(Number.isInteger(s.checkGen)).toBe(true)
    expect(s.checkGen).toBeGreaterThanOrEqual(0)
  })
})

describe('normalizeConfig', () => {
  test('undefined returns the default config', () => {
    expect(normalizeConfig(undefined)).toEqual(DEFAULT_CONFIG)
  })

  test('an empty object returns the default config', () => {
    expect(normalizeConfig({})).toEqual(DEFAULT_CONFIG)
  })

  test('valid custom numbers override the defaults field by field', () => {
    const c = normalizeConfig({
      softThreshold: 100_000,
      hardThreshold: 150_000,
      retryTurns: 7,
      retryMinutes: 2,
      countdownSeconds: 5,
      loopGuardTokens: 10_000,
    })
    expect(c).toEqual({
      softThreshold: 100_000,
      hardThreshold: 150_000,
      retryTurns: 7,
      retryMinutes: 2,
      countdownSeconds: 5,
      loopGuardTokens: 10_000,
      resumeCommand: '/auto-compact:pause',
    })
  })

  test('countdownSeconds 0 is allowed (min 0), while 0 for min-1 fields falls back', () => {
    expect(normalizeConfig({ countdownSeconds: 0 }).countdownSeconds).toBe(0)
    expect(normalizeConfig({ softThreshold: 0 }).softThreshold).toBe(200_000)
    expect(normalizeConfig({ hardThreshold: 0 }).hardThreshold).toBe(350_000)
    expect(normalizeConfig({ retryTurns: 0 }).retryTurns).toBe(3)
    expect(normalizeConfig({ retryMinutes: 0 }).retryMinutes).toBe(5)
    expect(normalizeConfig({ loopGuardTokens: 0 }).loopGuardTokens).toBe(50_000)
  })

  test('non-finite and negative numbers fall back to defaults', () => {
    expect(normalizeConfig({ softThreshold: NaN }).softThreshold).toBe(200_000)
    expect(normalizeConfig({ softThreshold: Infinity }).softThreshold).toBe(200_000)
    expect(normalizeConfig({ hardThreshold: -1 }).hardThreshold).toBe(350_000)
    expect(normalizeConfig({ retryTurns: -1 }).retryTurns).toBe(3)
    expect(normalizeConfig({ retryMinutes: NaN }).retryMinutes).toBe(5)
    expect(normalizeConfig({ countdownSeconds: -1 }).countdownSeconds).toBe(20)
    expect(normalizeConfig({ countdownSeconds: NaN }).countdownSeconds).toBe(20)
    expect(normalizeConfig({ loopGuardTokens: Infinity }).loopGuardTokens).toBe(50_000)
  })

  test('non-number values (string, boolean, null) fall back to defaults', () => {
    expect(normalizeConfig({ softThreshold: '200000' }).softThreshold).toBe(200_000)
    expect(normalizeConfig({ hardThreshold: true }).hardThreshold).toBe(350_000)
    expect(normalizeConfig({ retryTurns: null }).retryTurns).toBe(3)
    expect(normalizeConfig({ retryMinutes: undefined }).retryMinutes).toBe(5)
    expect(normalizeConfig({ countdownSeconds: '20' }).countdownSeconds).toBe(20)
    expect(normalizeConfig({ loopGuardTokens: {} }).loopGuardTokens).toBe(50_000)
  })

  test('invalid values fall back individually without clobbering other valid fields', () => {
    const c = normalizeConfig({
      softThreshold: 123_456,
      hardThreshold: NaN,
      retryTurns: 2,
      retryMinutes: null,
      countdownSeconds: 0,
      loopGuardTokens: 'nope',
    })
    expect(c).toEqual({
      softThreshold: 123_456,
      hardThreshold: 350_000,
      retryTurns: 2,
      retryMinutes: 5,
      countdownSeconds: 0,
      loopGuardTokens: 50_000,
      resumeCommand: '/auto-compact:pause',
    })
    // Every field invalid at once: the result is exactly the defaults.
    expect(
      normalizeConfig({
        softThreshold: NaN,
        hardThreshold: 'x',
        retryTurns: -1,
        retryMinutes: true,
        countdownSeconds: null,
        loopGuardTokens: Infinity,
      }),
    ).toEqual(DEFAULT_CONFIG)
  })
})

describe('non-main-agent events are strict no-ops in every phase', () => {
  const phases: TriggerPhase[] = ['idle', 'countdown', 'checking', 'compacting']

  for (const phase of phases) {
    const inPhase = (): TriggerState =>
      stateIn(phase, phase === 'countdown' ? { countdownGen: 3 } : phase === 'checking' ? { checkGen: 3 } : {})

    test(`turn.complete with isMainAgent false in ${phase}: unchanged state, no effects`, () => {
      const state = inPhase()
      const before = cloneState(state)
      // Token count far above hard: a subagent must never drive the trigger, whatever the count.
      const r = stepTrigger(state, { type: 'turn.complete', isMainAgent: false, tokens: 400_000, nowMs: T0 }, DEFAULT_CONFIG)
      expect(r.effects).toEqual([])
      expect(r.state).toEqual(before)
      expect(state).toEqual(before)
    })

    test(`turn.start with isMainAgent false in ${phase}: unchanged state, no effects`, () => {
      const state = inPhase()
      const before = cloneState(state)
      const r = stepTrigger(state, { type: 'turn.start', isMainAgent: false }, DEFAULT_CONFIG)
      expect(r.effects).toEqual([])
      expect(r.state).toEqual(before)
      expect(state).toEqual(before)
    })
  }
})

describe('turn.complete with missing or non-finite tokens is a strict no-op', () => {
  const badTokens: { label: string; tokens: number | undefined }[] = [
    { label: 'undefined', tokens: undefined },
    { label: 'NaN', tokens: NaN },
    { label: 'Infinity', tokens: Infinity },
  ]

  for (const { label, tokens } of badTokens) {
    test(`tokens ${label} with the loop guard armed and no baseline: baseline stays null, no effects`, () => {
      const state = armedLoopGuard() // armed: true, baseline: null
      const before = cloneState(state)
      const r = stepTrigger(state, { type: 'turn.complete', isMainAgent: true, tokens, nowMs: T0 }, DEFAULT_CONFIG)
      expect(r.effects).toEqual([])
      expect(r.state).toEqual(before)
      expect(r.state.loopGuard).toEqual({ armed: true, baseline: null })
    })

    test(`tokens ${label} with an active backoff: backoff is not decremented`, () => {
      const state = noLoopGuard({
        backoff: { turnsLeft: 2, untilMs: T0 + 10 * 60_000 },
        lastTokens: 210_000,
      })
      const before = cloneState(state)
      const r = stepTrigger(state, { type: 'turn.complete', isMainAgent: true, tokens, nowMs: T0 + 1_000 }, DEFAULT_CONFIG)
      expect(r.effects).toEqual([])
      expect(r.state.backoff).toEqual({ turnsLeft: 2, untilMs: T0 + 10 * 60_000 })
      expect(r.state).toEqual(before)
    })

    test(`tokens ${label} while the loop guard is held with a baseline: stays held, no effects`, () => {
      const state = noLoopGuard({
        loopGuard: { armed: true, baseline: 300_000 },
        lastTokens: 300_000,
      })
      const before = cloneState(state)
      const r = stepTrigger(state, { type: 'turn.complete', isMainAgent: true, tokens, nowMs: T0 + 1_000 }, DEFAULT_CONFIG)
      expect(r.effects).toEqual([])
      expect(r.state.loopGuard).toEqual({ armed: true, baseline: 300_000 })
      expect(r.state).toEqual(before)
    })
  }
})

describe('thresholds and countdown', () => {
  test('below softThreshold: stays idle, updates lastTokens, no action effects', () => {
    const r = stepTrigger(noLoopGuard(), { type: 'turn.complete', isMainAgent: true, tokens: 199_999, nowMs: T0 }, DEFAULT_CONFIG)
    expect(r.state.phase).toBe('idle')
    expect(r.state.lastTokens).toBe(199_999)
    expect(actions(r.effects)).toEqual([])
  })

  test('turn.complete while not idle (countdown, checking, compacting) is a strict no-op', () => {
    for (const phase of ['countdown', 'checking', 'compacting'] as const) {
      const state = stateIn(phase, { lastTokens: 210_000, countdownGen: 1, checkGen: 1 })
      const before = cloneState(state)
      const r = stepTrigger(state, { type: 'turn.complete', isMainAgent: true, tokens: 400_000, nowMs: T0 }, DEFAULT_CONFIG)
      expect(r.effects).toEqual([])
      expect(r.state).toEqual(before)
    }
  })

  test('retryWithoutCountdown clears if tokens drop below softThreshold', () => {
    const state = noLoopGuard({ retryWithoutCountdown: true, consecutiveFailures: 1 })
    const r = stepTrigger(state, { type: 'turn.complete', isMainAgent: true, tokens: 150_000, nowMs: T0 }, DEFAULT_CONFIG)
    expect(r.state.phase).toBe('idle')
    expect(r.state.retryWithoutCountdown).toBe(false)
    expect(actions(r.effects)).toEqual([])
  })

  test('at or above softThreshold and below hardThreshold: idle -> countdown with isHard false', () => {
    for (const tokens of [200_000, 250_000, 349_999]) {
      const state = noLoopGuard()
      const r = stepTrigger(state, { type: 'turn.complete', isMainAgent: true, tokens, nowMs: T0 }, DEFAULT_CONFIG)
      expect(r.state.phase).toBe('countdown')
      expect(r.state.lastTokens).toBe(tokens)
      const cd = ofType(r.effects, 'startCountdown')
      expect(cd.length).toBe(1)
      const start = one(cd, 'startCountdown')
      expect(start.seconds).toBe(20)
      expect(start.isHard).toBe(false)
      expect(start.tokens).toBe(tokens)
      expect(start.gen).toBeGreaterThan(state.countdownGen)
      expect(r.state.countdownGen).toBe(start.gen)
      const banner = ofType(r.effects, 'setBanner')
      expect(banner.length).toBe(1)
      const b0 = one(banner, 'setBanner')
      expect(typeof b0.text).toBe('string')
      expect((b0.text as string).length).toBeGreaterThan(0)
      const logs = ofType(r.effects, 'logState')
      expect(logs.some((l) => l.from === 'idle' && l.to === 'countdown')).toBe(true)
    }
  })

  test('at or above hardThreshold: startCountdown carries isHard true', () => {
    for (const tokens of [350_000, 400_000]) {
      const r = stepTrigger(noLoopGuard(), { type: 'turn.complete', isMainAgent: true, tokens, nowMs: T0 }, DEFAULT_CONFIG)
      expect(r.state.phase).toBe('countdown')
      const cd = ofType(r.effects, 'startCountdown')
      expect(cd.length).toBe(1)
      const start = one(cd, 'startCountdown')
      expect(start.isHard).toBe(true)
      expect(start.tokens).toBe(tokens)
    }
  })

  test('countdown.done with matching gen below hard: -> checking, emits startCheck with an incremented checkGen', () => {
    const r1 = stepTrigger(noLoopGuard(), { type: 'turn.complete', isMainAgent: true, tokens: 210_000, nowMs: T0 }, DEFAULT_CONFIG)
    const gen = one(ofType(r1.effects, 'startCountdown'), 'startCountdown').gen
    const r2 = stepTrigger(r1.state, { type: 'countdown.done', gen, nowMs: T0 + 20_000 }, DEFAULT_CONFIG)
    expect(r2.state.phase).toBe('checking')
    const sc = ofType(r2.effects, 'startCheck')
    expect(sc.length).toBe(1)
    const startCheck = one(sc, 'startCheck')
    expect(startCheck.gen).toBeGreaterThan(r1.state.checkGen)
    expect(r2.state.checkGen).toBe(startCheck.gen)
    expect(hasType(r2.effects, 'runCompact')).toBe(false)
    expect(ofType(r2.effects, 'logState').some((l) => l.from === 'countdown' && l.to === 'checking')).toBe(true)
    // The banner is cleared or updated, never left carrying the stale countdown text silently:
    const banners = ofType(r2.effects, 'setBanner')
    expect(banners.length).toBeGreaterThanOrEqual(1)
    for (const b of banners) {
      expect(b.text === null || (typeof b.text === 'string' && b.text.length > 0)).toBe(true)
    }
  })

  test('countdown.done with matching gen at or above hard: -> compacting directly, skipping the safety check', () => {
    const r1 = stepTrigger(noLoopGuard(), { type: 'turn.complete', isMainAgent: true, tokens: 360_000, nowMs: T0 }, DEFAULT_CONFIG)
    const gen = one(ofType(r1.effects, 'startCountdown'), 'startCountdown').gen
    const r2 = stepTrigger(r1.state, { type: 'countdown.done', gen, nowMs: T0 + 20_000 }, DEFAULT_CONFIG)
    expect(r2.state.phase).toBe('compacting')
    expect(hasType(r2.effects, 'runCompact')).toBe(true)
    expect(hasType(r2.effects, 'startCheck')).toBe(false)
    expect(ofType(r2.effects, 'setBanner').some((b) => b.text === null)).toBe(true)
    expect(ofType(r2.effects, 'logState').some((l) => l.from === 'countdown' && l.to === 'compacting')).toBe(true)
  })

  test('countdownSeconds 0: at soft, idle -> checking directly with zero startCountdown effects', () => {
    const cfg = { ...DEFAULT_CONFIG, countdownSeconds: 0 }
    const r = stepTrigger(noLoopGuard(), { type: 'turn.complete', isMainAgent: true, tokens: 210_000, nowMs: T0 }, cfg)
    expect(hasType(r.effects, 'startCountdown')).toBe(false)
    expect(r.state.phase).toBe('checking')
    expect(hasType(r.effects, 'startCheck')).toBe(true)
    expect(hasType(r.effects, 'runCompact')).toBe(false)
  })

  test('countdownSeconds 0: at hard, idle -> compacting directly with zero startCountdown effects', () => {
    const cfg = { ...DEFAULT_CONFIG, countdownSeconds: 0 }
    const r = stepTrigger(noLoopGuard(), { type: 'turn.complete', isMainAgent: true, tokens: 350_000, nowMs: T0 }, cfg)
    expect(hasType(r.effects, 'startCountdown')).toBe(false)
    expect(r.state.phase).toBe('compacting')
    expect(hasType(r.effects, 'runCompact')).toBe(true)
    expect(hasType(r.effects, 'startCheck')).toBe(false)
  })
})

describe('cancellation via turn.start and stale generations', () => {
  test('main turn.start during countdown: -> idle, cancelCountdown, setBanner null, logState', () => {
    const r1 = stepTrigger(noLoopGuard(), { type: 'turn.complete', isMainAgent: true, tokens: 210_000, nowMs: T0 }, DEFAULT_CONFIG)
    const r2 = stepTrigger(r1.state, { type: 'turn.start', isMainAgent: true }, DEFAULT_CONFIG)
    expect(r2.state.phase).toBe('idle')
    expect(hasType(r2.effects, 'cancelCountdown')).toBe(true)
    expect(ofType(r2.effects, 'setBanner').some((b) => b.text === null)).toBe(true)
    expect(ofType(r2.effects, 'logState').some((l) => l.from === 'countdown' && l.to === 'idle')).toBe(true)
  })

  test('the next main turn.complete after a cancellation starts a fresh countdown with a higher gen', () => {
    const r1 = stepTrigger(noLoopGuard(), { type: 'turn.complete', isMainAgent: true, tokens: 210_000, nowMs: T0 }, DEFAULT_CONFIG)
    const gen1 = one(ofType(r1.effects, 'startCountdown'), 'startCountdown').gen
    const r2 = stepTrigger(r1.state, { type: 'turn.start', isMainAgent: true }, DEFAULT_CONFIG)
    const r3 = stepTrigger(r2.state, { type: 'turn.complete', isMainAgent: true, tokens: 220_000, nowMs: T0 + 5_000 }, DEFAULT_CONFIG)
    expect(r3.state.phase).toBe('countdown')
    const cd = ofType(r3.effects, 'startCountdown')
    expect(cd.length).toBe(1)
    const start = one(cd, 'startCountdown')
    expect(start.gen).toBeGreaterThan(gen1)
    expect(r3.state.countdownGen).toBe(start.gen)
  })

  test('main turn.start during checking: -> idle, abortCheck, setBanner null, logState', () => {
    const { state } = toChecking()
    const r = stepTrigger(state, { type: 'turn.start', isMainAgent: true }, DEFAULT_CONFIG)
    expect(r.state.phase).toBe('idle')
    expect(hasType(r.effects, 'abortCheck')).toBe(true)
    expect(ofType(r.effects, 'setBanner').some((b) => b.text === null)).toBe(true)
    expect(ofType(r.effects, 'logState').some((l) => l.from === 'checking' && l.to === 'idle')).toBe(true)
  })

  test('a stale countdown.done (wrong gen) is a strict no-op', () => {
    const r1 = stepTrigger(noLoopGuard(), { type: 'turn.complete', isMainAgent: true, tokens: 210_000, nowMs: T0 }, DEFAULT_CONFIG)
    const gen = one(ofType(r1.effects, 'startCountdown'), 'startCountdown').gen
    const before = cloneState(r1.state)
    for (const staleGen of [gen + 1, gen + 999]) {
      const r = stepTrigger(r1.state, { type: 'countdown.done', gen: staleGen, nowMs: T0 + 20_000 }, DEFAULT_CONFIG)
      expect(r.effects).toEqual([])
      expect(r.state).toEqual(before)
    }
  })

  test('a stale countdown.done (wrong phase) is a strict no-op', () => {
    const state = noLoopGuard({ lastTokens: 210_000 })
    const before = cloneState(state)
    const r = stepTrigger(state, { type: 'countdown.done', gen: 999, nowMs: T0 + 20_000 }, DEFAULT_CONFIG)
    expect(r.effects).toEqual([])
    expect(r.state).toEqual(before)
  })

  test('a stale check.result (wrong gen) is a strict no-op', () => {
    const { state, checkGen } = toChecking()
    const before = cloneState(state)
    for (const staleGen of [checkGen + 1, checkGen + 999]) {
      const r = stepTrigger(state, { type: 'check.result', gen: staleGen, outcome: 'safe', nowMs: T0 + 30_000 }, DEFAULT_CONFIG)
      expect(r.effects).toEqual([])
      expect(r.state).toEqual(before)
    }
  })

  test('a stale check.result (wrong phase, e.g. after an abort) is a strict no-op', () => {
    const { state, checkGen } = toChecking()
    const aborted = stepTrigger(state, { type: 'turn.start', isMainAgent: true }, DEFAULT_CONFIG)
    const before = cloneState(aborted.state)
    const r = stepTrigger(
      aborted.state,
      { type: 'check.result', gen: checkGen, outcome: 'safe', nowMs: T0 + 30_000 },
      DEFAULT_CONFIG,
    )
    expect(r.effects).toEqual([])
    expect(r.state).toEqual(before)
  })
})

describe('safety check outcomes', () => {
  test("check.result 'safe': -> compacting, emits runCompact and logState", () => {
    const { state, checkGen } = toChecking()
    const r = stepTrigger(state, { type: 'check.result', gen: checkGen, outcome: 'safe', nowMs: T0 + 30_000 }, DEFAULT_CONFIG)
    expect(r.state.phase).toBe('compacting')
    expect(hasType(r.effects, 'runCompact')).toBe(true)
    expect(ofType(r.effects, 'logState').some((l) => l.from === 'checking' && l.to === 'compacting')).toBe(true)
  })

  for (const outcome of ['not-now', 'no-answer'] as const) {
    test(`check.result '${outcome}': -> idle and sets backoff from the config`, () => {
      const { state, checkGen } = toChecking()
      const r = stepTrigger(state, { type: 'check.result', gen: checkGen, outcome, nowMs: T0 + 30_000 }, DEFAULT_CONFIG)
      expect(r.state.phase).toBe('idle')
      expect(r.state.backoff).toEqual({ turnsLeft: 3, untilMs: T0 + 30_000 + 5 * 60_000 })
      expect(ofType(r.effects, 'logState').length).toBeGreaterThanOrEqual(1)
    })
  }

  test("check.result 'not-now' with a custom config uses retryTurns and retryMinutes", () => {
    const cfg = { ...DEFAULT_CONFIG, retryTurns: 2, retryMinutes: 1 }
    const r1 = stepTrigger(noLoopGuard(), { type: 'turn.complete', isMainAgent: true, tokens: 210_000, nowMs: T0 }, cfg)
    const gen = one(ofType(r1.effects, 'startCountdown'), 'startCountdown').gen
    const r2 = stepTrigger(r1.state, { type: 'countdown.done', gen, nowMs: T0 + 20_000 }, cfg)
    const checkGen = one(ofType(r2.effects, 'startCheck'), 'startCheck').gen
    const r3 = stepTrigger(r2.state, { type: 'check.result', gen: checkGen, outcome: 'not-now', nowMs: T0 + 30_000 }, cfg)
    expect(r3.state.backoff).toEqual({ turnsLeft: 2, untilMs: T0 + 30_000 + 60_000 })
  })
})

describe('backoff', () => {
  test('below hardThreshold with active backoff: turn ends hold and decrement turnsLeft; fires when it reaches 0', () => {
    let state = noLoopGuard({ backoff: { turnsLeft: 3, untilMs: T0 + 10 * 60_000 } })
    // Turn 1: above soft but under hard, backoff still has turns -> hold, decrement to 2.
    let r = stepTrigger(state, { type: 'turn.complete', isMainAgent: true, tokens: 210_000, nowMs: T0 + 1_000 }, DEFAULT_CONFIG)
    expect(r.state.phase).toBe('idle')
    expect(hasType(r.effects, 'startCountdown')).toBe(false)
    expect(r.state.backoff).toEqual({ turnsLeft: 2, untilMs: T0 + 10 * 60_000 })
    // Turn 2: decrement to 1, still holding.
    state = r.state
    r = stepTrigger(state, { type: 'turn.complete', isMainAgent: true, tokens: 215_000, nowMs: T0 + 2_000 }, DEFAULT_CONFIG)
    expect(r.state.phase).toBe('idle')
    expect(r.state.backoff).toEqual({ turnsLeft: 1, untilMs: T0 + 10 * 60_000 })
    // Turn 3: turnsLeft reaches 0 -> the backoff expires and the trigger fires on this turn end.
    state = r.state
    r = stepTrigger(state, { type: 'turn.complete', isMainAgent: true, tokens: 220_000, nowMs: T0 + 3_000 }, DEFAULT_CONFIG)
    expect(r.state.phase).toBe('countdown')
    expect(ofType(r.effects, 'startCountdown').length).toBe(1)
    expect(r.state.backoff).toBeNull()
  })

  test('backoff decrements on every main turn end, including below softThreshold', () => {
    const state = noLoopGuard({ backoff: { turnsLeft: 2, untilMs: T0 + 10 * 60_000 } })
    const r = stepTrigger(state, { type: 'turn.complete', isMainAgent: true, tokens: 150_000, nowMs: T0 + 1_000 }, DEFAULT_CONFIG)
    expect(r.state.phase).toBe('idle')
    expect(actions(r.effects)).toEqual([])
    expect(r.state.backoff).toEqual({ turnsLeft: 1, untilMs: T0 + 10 * 60_000 })
  })

  test('backoff expires on time: nowMs >= untilMs triggers even with turnsLeft remaining', () => {
    const state = noLoopGuard({ backoff: { turnsLeft: 3, untilMs: T0 + 5 * 60_000 } })
    // nowMs exactly equal to untilMs: the "nowMs >= untilMs" boundary expires the backoff.
    const r = stepTrigger(state, { type: 'turn.complete', isMainAgent: true, tokens: 210_000, nowMs: T0 + 5 * 60_000 }, DEFAULT_CONFIG)
    expect(r.state.phase).toBe('countdown')
    expect(ofType(r.effects, 'startCountdown').length).toBe(1)
  })

  test('at or above hardThreshold an active backoff is skipped: triggers immediately', () => {
    const state = noLoopGuard({ backoff: { turnsLeft: 3, untilMs: T0 + 10 * 60_000 } })
    const r = stepTrigger(state, { type: 'turn.complete', isMainAgent: true, tokens: 360_000, nowMs: T0 + 1_000 }, DEFAULT_CONFIG)
    expect(r.state.phase).toBe('countdown')
    const cd = ofType(r.effects, 'startCountdown')
    expect(cd.length).toBe(1)
    expect(one(cd, 'startCountdown').isHard).toBe(true)
  })
})

describe('compact.completed', () => {
  const expectFullyReset = (s: TriggerState) => {
    expect(s.phase).toBe('idle')
    expect(s.backoff).toBeNull()
    expect(s.consecutiveFailures).toBe(0)
    expect(s.retryWithoutCountdown).toBe(false)
    expect(s.loopGuard).toEqual({ armed: true, baseline: null })
  }

  test('from idle with backoff, failures and retryWithoutCountdown: clears all of it and re-arms the loop guard', () => {
    const state = noLoopGuard({
      backoff: { turnsLeft: 2, untilMs: T0 + 60_000 },
      consecutiveFailures: 2,
      retryWithoutCountdown: true,
      loopGuard: { armed: false, baseline: 250_000 },
      lastTokens: 250_000,
    })
    const r = stepTrigger(state, { type: 'compact.completed' }, DEFAULT_CONFIG)
    expectFullyReset(r.state)
    expect(hasType(r.effects, 'cancelCountdown')).toBe(false)
    expect(hasType(r.effects, 'abortCheck')).toBe(false)
    expect(ofType(r.effects, 'setBanner').some((b) => b.text === null)).toBe(true)
  })

  test('from countdown: cancels the countdown, clears the banner, resets state', () => {
    const r1 = stepTrigger(noLoopGuard(), { type: 'turn.complete', isMainAgent: true, tokens: 210_000, nowMs: T0 }, DEFAULT_CONFIG)
    const r = stepTrigger(r1.state, { type: 'compact.completed' }, DEFAULT_CONFIG)
    expectFullyReset(r.state)
    expect(hasType(r.effects, 'cancelCountdown')).toBe(true)
    expect(hasType(r.effects, 'abortCheck')).toBe(false)
    expect(ofType(r.effects, 'setBanner').some((b) => b.text === null)).toBe(true)
  })

  test('from checking: aborts the check, clears the banner, resets state', () => {
    const { state } = toChecking()
    const r = stepTrigger(state, { type: 'compact.completed' }, DEFAULT_CONFIG)
    expectFullyReset(r.state)
    expect(hasType(r.effects, 'abortCheck')).toBe(true)
    expect(hasType(r.effects, 'cancelCountdown')).toBe(false)
    expect(ofType(r.effects, 'setBanner').some((b) => b.text === null)).toBe(true)
  })

  test('from compacting: resets state, clears the banner, re-arms the loop guard', () => {
    const state = stateIn('compacting', { loopGuard: { armed: false, baseline: 250_000 } })
    const r = stepTrigger(state, { type: 'compact.completed' }, DEFAULT_CONFIG)
    expectFullyReset(r.state)
    expect(hasType(r.effects, 'cancelCountdown')).toBe(false)
    expect(hasType(r.effects, 'abortCheck')).toBe(false)
    expect(ofType(r.effects, 'setBanner').some((b) => b.text === null)).toBe(true)
  })

  test('leaves paused and pauseReason untouched: a user-paused session stays paused', () => {
    const state = stateIn('idle', { paused: true, pauseReason: 'user' })
    const r = stepTrigger(state, { type: 'compact.completed' }, DEFAULT_CONFIG)
    expect(r.state.paused).toBe(true)
    expect(r.state.pauseReason).toBe('user')
    expectFullyReset({ ...r.state, paused: false, pauseReason: null })
  })

  test('a failure-paused session stays paused through compact.completed', () => {
    const state = stateIn('idle', { paused: true, pauseReason: 'failures', consecutiveFailures: 3 })
    const r = stepTrigger(state, { type: 'compact.completed' }, DEFAULT_CONFIG)
    expect(r.state.paused).toBe(true)
    expect(r.state.pauseReason).toBe('failures')
  })
})

describe('loop guard', () => {
  test('armed with no baseline: the first finite-token main turn end sets the baseline and stays idle', () => {
    const state = armedLoopGuard() // armed: true, baseline: null
    const r = stepTrigger(state, { type: 'turn.complete', isMainAgent: true, tokens: 120_000, nowMs: T0 }, DEFAULT_CONFIG)
    expect(r.state.phase).toBe('idle')
    expect(r.state.loopGuard).toEqual({ armed: true, baseline: 120_000 })
    const lg = ofType(r.effects, 'logLoopGuard')
    expect(lg.length).toBe(1)
    const lg0 = one(lg, 'logLoopGuard')
    expect(lg0.action).toBe('baseline')
    expect(lg0.tokens).toBe(120_000)
    expect(lg0.baseline).toBe(120_000)
    expect(lg0.loopGuardTokens).toBe(50_000)
  })

  test('the baseline-setting turn never triggers, even when tokens are already at or above hardThreshold', () => {
    const state = armedLoopGuard()
    const r = stepTrigger(state, { type: 'turn.complete', isMainAgent: true, tokens: 400_000, nowMs: T0 }, DEFAULT_CONFIG)
    expect(r.state.phase).toBe('idle')
    expect(r.state.loopGuard).toEqual({ armed: true, baseline: 400_000 })
    expect(ofType(r.effects, 'logLoopGuard').some((l) => l.action === 'baseline')).toBe(true)
    expect(hasType(r.effects, 'startCountdown')).toBe(false)
    expect(hasType(r.effects, 'runCompact')).toBe(false)
  })

  test('below baseline + loopGuardTokens: holds, stays idle, emits logLoopGuard held', () => {
    const state = noLoopGuard({ loopGuard: { armed: true, baseline: 250_000 }, lastTokens: 250_000 })
    const r = stepTrigger(state, { type: 'turn.complete', isMainAgent: true, tokens: 299_999, nowMs: T0 + 1_000 }, DEFAULT_CONFIG)
    expect(r.state.phase).toBe('idle')
    expect(r.state.loopGuard).toEqual({ armed: true, baseline: 250_000 })
    const lg = ofType(r.effects, 'logLoopGuard')
    expect(lg.length).toBe(1)
    const lg0 = one(lg, 'logLoopGuard')
    expect(lg0.action).toBe('held')
    expect(lg0.tokens).toBe(299_999)
    expect(lg0.baseline).toBe(250_000)
    expect(lg0.loopGuardTokens).toBe(50_000)
    expect(hasType(r.effects, 'startCountdown')).toBe(false)
  })

  test('the hold applies at the hard threshold too: tokens above hard do not trigger while held', () => {
    const state = noLoopGuard({ loopGuard: { armed: true, baseline: 320_000 }, lastTokens: 320_000 })
    const r = stepTrigger(state, { type: 'turn.complete', isMainAgent: true, tokens: 360_000, nowMs: T0 + 1_000 }, DEFAULT_CONFIG)
    expect(r.state.phase).toBe('idle')
    expect(r.state.loopGuard).toEqual({ armed: true, baseline: 320_000 })
    expect(ofType(r.effects, 'logLoopGuard').some((l) => l.action === 'held')).toBe(true)
    expect(hasType(r.effects, 'startCountdown')).toBe(false)
    expect(hasType(r.effects, 'runCompact')).toBe(false)
  })

  test('a custom loopGuardTokens is respected: growth beyond it disarms and evaluates thresholds', () => {
    const cfg = { ...DEFAULT_CONFIG, loopGuardTokens: 10_000 }
    // 255_000 < 250_000 + 10_000 = 260_000: held.
    const held = stepTrigger(
      noLoopGuard({ loopGuard: { armed: true, baseline: 250_000 } }),
      { type: 'turn.complete', isMainAgent: true, tokens: 255_000, nowMs: T0 },
      cfg,
    )
    expect(held.state.phase).toBe('idle')
    expect(ofType(held.effects, 'logLoopGuard').some((l) => l.action === 'held' && l.loopGuardTokens === 10_000)).toBe(true)
    // 261_000 >= 260_000: disarms and evaluates on the same turn end (261_000 >= soft -> countdown).
    const disarmed = stepTrigger(
      noLoopGuard({ loopGuard: { armed: true, baseline: 250_000 } }),
      { type: 'turn.complete', isMainAgent: true, tokens: 261_000, nowMs: T0 },
      cfg,
    )
    expect(disarmed.state.loopGuard).toEqual({ armed: false, baseline: null })
    expect(disarmed.state.phase).toBe('countdown')
    expect(ofType(disarmed.effects, 'startCountdown').length).toBe(1)
  })

  test('reaching baseline + loopGuardTokens disarms and evaluates thresholds on that same turn end (soft range)', () => {
    const state = noLoopGuard({ loopGuard: { armed: true, baseline: 150_000 } })
    // 200_000 >= 150_000 + 50_000: disarm, then evaluate: 200_000 >= soft -> countdown.
    const r = stepTrigger(state, { type: 'turn.complete', isMainAgent: true, tokens: 200_000, nowMs: T0 }, DEFAULT_CONFIG)
    expect(r.state.loopGuard).toEqual({ armed: false, baseline: null })
    expect(r.state.phase).toBe('countdown')
    expect(ofType(r.effects, 'startCountdown').length).toBe(1)
  })

  test('disarming at the hard threshold evaluates to a hard countdown on the same turn end', () => {
    const state = noLoopGuard({ loopGuard: { armed: true, baseline: 300_000 } })
    // 355_000 >= 300_000 + 50_000 = 350_000: disarm, then evaluate: 355_000 >= hard -> hard countdown.
    const r = stepTrigger(state, { type: 'turn.complete', isMainAgent: true, tokens: 355_000, nowMs: T0 }, DEFAULT_CONFIG)
    expect(r.state.loopGuard).toEqual({ armed: false, baseline: null })
    expect(r.state.phase).toBe('countdown')
    const cd = ofType(r.effects, 'startCountdown')
    expect(cd.length).toBe(1)
    expect(one(cd, 'startCountdown').isHard).toBe(true)
  })

  test('a disarmed loop guard does not hold: the next turn end evaluates thresholds directly', () => {
    const state = noLoopGuard({ loopGuard: { armed: false, baseline: null } })
    const r = stepTrigger(state, { type: 'turn.complete', isMainAgent: true, tokens: 250_000, nowMs: T0 }, DEFAULT_CONFIG)
    expect(r.state.phase).toBe('countdown')
    expect(hasType(r.effects, 'logLoopGuard')).toBe(false)
  })
})

describe('command.finished and the 3-failure self-pause', () => {
  test('compacted true is a strict no-op', () => {
    const state = stateIn('compacting', { loopGuard: { armed: false, baseline: 250_000 } })
    const before = cloneState(state)
    const r = stepTrigger(state, { type: 'command.finished', compacted: true, refused: false }, DEFAULT_CONFIG)
    expect(r.effects).toEqual([])
    expect(r.state).toEqual(before)
  })

  for (const refused of [true, false]) {
    test(`compacted false with refused ${refused}: increments failures, goes idle, sets retryWithoutCountdown`, () => {
      const state = stateIn('compacting', { loopGuard: { armed: false, baseline: 250_000 } })
      const r = stepTrigger(state, { type: 'command.finished', compacted: false, refused }, DEFAULT_CONFIG)
      expect(r.state.phase).toBe('idle')
      expect(r.state.consecutiveFailures).toBe(1)
      expect(r.state.retryWithoutCountdown).toBe(true)
    })
  }

  test('after a failure, the next main turn end above soft goes straight to compacting, skipping countdown and check', () => {
    const state = noLoopGuard({ retryWithoutCountdown: true, consecutiveFailures: 1 })
    const r = stepTrigger(state, { type: 'turn.complete', isMainAgent: true, tokens: 210_000, nowMs: T0 }, DEFAULT_CONFIG)
    expect(r.state.phase).toBe('compacting')
    expect(r.state.retryWithoutCountdown).toBe(false)
    expect(hasType(r.effects, 'runCompact')).toBe(true)
    expect(hasType(r.effects, 'startCountdown')).toBe(false)
    expect(hasType(r.effects, 'startCheck')).toBe(false)
  })

  // I-2: an aborted command.finished (Escape / plain cancel) is not a failure.
  test('I-2 aborted from compacting: idle without a failure count, retry flag cleared, backoff untouched, state logged', () => {
    const state = stateIn('compacting', { lastTokens: 210_000 })
    const r = stepTrigger(state, { type: 'command.finished', compacted: false, refused: false, aborted: true, detail: 'escape' }, DEFAULT_CONFIG)
    expect(r.state.phase).toBe('idle')
    expect(ofType(r.effects, 'logState').some((l) => l.from === 'compacting' && l.to === 'idle')).toBe(true)
    expect(r.state.consecutiveFailures).toBe(0)
    expect(r.state.retryWithoutCountdown).toBe(false)
    expect(r.state.backoff).toBeNull()
    expect(r.state.paused).toBe(false)
    expect(hasType(r.effects, 'toast')).toBe(false)
  })

  test('I-2 aborted from idle: no logState effect, counters untouched', () => {
    const state = noLoopGuard({ consecutiveFailures: 2 })
    const r = stepTrigger(state, { type: 'command.finished', compacted: false, refused: false, aborted: true }, DEFAULT_CONFIG)
    expect(r.effects).toEqual([])
    expect(r.state.phase).toBe('idle')
    expect(r.state.consecutiveFailures).toBe(2)
  })

  test('I-2 the next main turn end above soft after an abort starts a normal countdown, not an immediate compaction', () => {
    const compacting = stateIn('compacting', { lastTokens: 210_000 })
    const aborted = stepTrigger(compacting, { type: 'command.finished', compacted: false, refused: false, aborted: true }, DEFAULT_CONFIG)
    const r = stepTrigger(aborted.state, { type: 'turn.complete', isMainAgent: true, tokens: 210_000, nowMs: T0 }, DEFAULT_CONFIG)
    expect(r.state.phase).toBe('countdown')
    expect(ofType(r.effects, 'startCountdown').length).toBe(1)
    expect(hasType(r.effects, 'runCompact')).toBe(false)
    expect(hasType(r.effects, 'startCheck')).toBe(false)
  })

  test('I-2 three consecutive aborts do not self-pause, and a later real failure still counts from zero', () => {
    let state = stateIn('compacting')
    for (let i = 0; i < 3; i++) {
      const r = stepTrigger(state, { type: 'command.finished', compacted: false, refused: false, aborted: true, detail: `escape ${i}` }, DEFAULT_CONFIG)
      state = r.state
      expect(state.consecutiveFailures).toBe(0)
      expect(state.paused).toBe(false)
      expect(state.pauseReason).toBeNull()
      expect(hasType(r.effects, 'toast')).toBe(false)
    }
    // Non-aborted failures still increment and set the retry flag (the self-pause at 3
    // is covered above); an abort must not have armed anything.
    const failed = stepTrigger(state, { type: 'command.finished', compacted: false, refused: false }, DEFAULT_CONFIG)
    expect(failed.state.consecutiveFailures).toBe(1)
    expect(failed.state.retryWithoutCountdown).toBe(true)
  })

  test('three consecutive failures self-pause with a toast mentioning the pause', () => {
    let state = stateIn('compacting')
    for (let i = 1; i <= 2; i++) {
      const r = stepTrigger(state, { type: 'command.finished', compacted: false, refused: false, detail: `boom ${i}` }, DEFAULT_CONFIG)
      state = r.state
      expect(state.consecutiveFailures).toBe(i)
      expect(state.paused).toBe(false)
    }
    const r3 = stepTrigger(state, { type: 'command.finished', compacted: false, refused: true, detail: 'boom 3' }, DEFAULT_CONFIG)
    expect(r3.state.phase).toBe('idle')
    expect(r3.state.consecutiveFailures).toBe(3)
    expect(r3.state.paused).toBe(true)
    expect(r3.state.pauseReason).toBe('failures')
    expect(r3.state.retryWithoutCountdown).toBe(false)
    const toasts = ofType(r3.effects, 'toast')
    expect(toasts.length).toBeGreaterThanOrEqual(1)
    const toast = one(toasts, 'toast')
    expect(toast.text.length).toBeGreaterThan(0)
    expect(toast.text).toMatch(/pause|fail/i)
    // The default config names the Claude Code command; another adapter's config names its own.
    expect(toast.text).toBe('auto-compact: paused after 3 compaction failures (/auto-compact:pause to resume)')
    const other = stepTrigger(state, { type: 'command.finished', compacted: false, refused: true }, { ...DEFAULT_CONFIG, resumeCommand: '/other-pause' })
    expect(one(ofType(other.effects, 'toast'), 'toast').text).toBe('auto-compact: paused after 3 compaction failures (/other-pause to resume)')
  })

  test('compact.completed after 2 failures resets the counter so the next failure starts at 1', () => {
    let state = stateIn('compacting')
    state = stepTrigger(state, { type: 'command.finished', compacted: false, refused: false }, DEFAULT_CONFIG).state
    state = stepTrigger(state, { type: 'command.finished', compacted: false, refused: false }, DEFAULT_CONFIG).state
    expect(state.consecutiveFailures).toBe(2)
    state = stepTrigger(state, { type: 'compact.completed' }, DEFAULT_CONFIG).state
    expect(state.consecutiveFailures).toBe(0)
    state = stepTrigger(state, { type: 'command.finished', compacted: false, refused: false }, DEFAULT_CONFIG).state
    expect(state.consecutiveFailures).toBe(1)
    expect(state.paused).toBe(false)
  })
})

describe('pause.toggle', () => {
  test('from idle: sets paused with reason user', () => {
    const r = stepTrigger(createInitialState(), { type: 'pause.toggle' }, DEFAULT_CONFIG)
    expect(r.state.paused).toBe(true)
    expect(r.state.pauseReason).toBe('user')
    expect(r.state.phase).toBe('idle')
  })

  test('from countdown: cancels the countdown, clears the banner, pauses', () => {
    const r1 = stepTrigger(noLoopGuard(), { type: 'turn.complete', isMainAgent: true, tokens: 210_000, nowMs: T0 }, DEFAULT_CONFIG)
    const r = stepTrigger(r1.state, { type: 'pause.toggle' }, DEFAULT_CONFIG)
    expect(r.state.paused).toBe(true)
    expect(r.state.pauseReason).toBe('user')
    expect(r.state.phase).toBe('idle')
    expect(hasType(r.effects, 'cancelCountdown')).toBe(true)
    expect(ofType(r.effects, 'setBanner').some((b) => b.text === null)).toBe(true)
  })

  test('from checking: aborts the check, clears the banner, pauses', () => {
    const { state } = toChecking()
    const r = stepTrigger(state, { type: 'pause.toggle' }, DEFAULT_CONFIG)
    expect(r.state.paused).toBe(true)
    expect(r.state.pauseReason).toBe('user')
    expect(r.state.phase).toBe('idle')
    expect(hasType(r.effects, 'abortCheck')).toBe(true)
    expect(ofType(r.effects, 'setBanner').some((b) => b.text === null)).toBe(true)
  })

  test('while paused, a main turn end above soft or hard stays idle with no trigger effects', () => {
    for (const tokens of [210_000, 360_000]) {
      const state = noLoopGuard({ paused: true, pauseReason: 'user' })
      const r = stepTrigger(state, { type: 'turn.complete', isMainAgent: true, tokens, nowMs: T0 }, DEFAULT_CONFIG)
      expect(r.state.phase).toBe('idle')
      expect(actions(r.effects)).toEqual([])
      expect(hasType(r.effects, 'startCountdown')).toBe(false)
      expect(hasType(r.effects, 'startCheck')).toBe(false)
      expect(hasType(r.effects, 'runCompact')).toBe(false)
      expect(r.state.paused).toBe(true)
      expect(r.state.pauseReason).toBe('user')
    }
  })

  test('toggling again resumes from a user pause', () => {
    const paused = stepTrigger(createInitialState(), { type: 'pause.toggle' }, DEFAULT_CONFIG).state
    const r = stepTrigger(paused, { type: 'pause.toggle' }, DEFAULT_CONFIG)
    expect(r.state.paused).toBe(false)
    expect(r.state.pauseReason).toBeNull()
  })

  test('resuming from a failures pause clears consecutiveFailures', () => {
    const paused = stateIn('idle', { paused: true, pauseReason: 'failures', consecutiveFailures: 3 })
    const r = stepTrigger(paused, { type: 'pause.toggle' }, DEFAULT_CONFIG)
    expect(r.state.paused).toBe(false)
    expect(r.state.pauseReason).toBeNull()
    expect(r.state.consecutiveFailures).toBe(0)
  })

  test('after a user pause and resume, normal triggering works immediately on the next turn end', () => {
    const paused = stepTrigger(noLoopGuard(), { type: 'pause.toggle' }, DEFAULT_CONFIG).state
    const resumed = stepTrigger(paused, { type: 'pause.toggle' }, DEFAULT_CONFIG).state
    const r = stepTrigger(resumed, { type: 'turn.complete', isMainAgent: true, tokens: 210_000, nowMs: T0 }, DEFAULT_CONFIG)
    expect(r.state.phase).toBe('countdown')
    expect(ofType(r.effects, 'startCountdown').length).toBe(1)
  })

  // M-3: a pause (and the resume after it) clears a stale retry flag, so re-arm always
  // goes through the normal countdown.
  test('M-3 pausing clears retryWithoutCountdown; resuming keeps it clear; the next turn end counts down normally', () => {
    // A failure armed the retry flag.
    const failed = stepTrigger(
      stateIn('compacting', { lastTokens: 210_000 }),
      { type: 'command.finished', compacted: false, refused: false },
      DEFAULT_CONFIG,
    ).state
    expect(failed.retryWithoutCountdown).toBe(true)
    // Pausing clears it.
    const paused = stepTrigger(failed, { type: 'pause.toggle' }, DEFAULT_CONFIG).state
    expect(paused.paused).toBe(true)
    expect(paused.retryWithoutCountdown).toBe(false)
    // Resuming keeps it clear.
    const resumed = stepTrigger(paused, { type: 'pause.toggle' }, DEFAULT_CONFIG).state
    expect(resumed.paused).toBe(false)
    expect(resumed.pauseReason).toBeNull()
    expect(resumed.retryWithoutCountdown).toBe(false)
    // The next turn end above soft starts a normal countdown, not an immediate compaction.
    const r = stepTrigger(resumed, { type: 'turn.complete', isMainAgent: true, tokens: 210_000, nowMs: T0 }, DEFAULT_CONFIG)
    expect(r.state.phase).toBe('countdown')
    expect(ofType(r.effects, 'startCountdown').length).toBe(1)
    expect(hasType(r.effects, 'runCompact')).toBe(false)
  })

  test('M-3 pausing from the countdown phase also clears a stale retry flag', () => {
    const state = stateIn('countdown', { countdownGen: 1, lastTokens: 210_000, retryWithoutCountdown: true })
    const r = stepTrigger(state, { type: 'pause.toggle' }, DEFAULT_CONFIG)
    expect(r.state.paused).toBe(true)
    expect(r.state.phase).toBe('idle')
    expect(r.state.retryWithoutCountdown).toBe(false)
    expect(hasType(r.effects, 'cancelCountdown')).toBe(true)
  })
})

describe('session.reset', () => {
  test('from idle: the state is exactly createInitialState()', () => {
    const state = noLoopGuard({ lastTokens: 250_000, loopGuard: { armed: true, baseline: 250_000 } })
    const r = stepTrigger(state, { type: 'session.reset' }, DEFAULT_CONFIG)
    expect(r.state).toEqual(createInitialState())
  })

  test('unpauses a user-paused session', () => {
    const state = stateIn('idle', { paused: true, pauseReason: 'user', consecutiveFailures: 0 })
    const r = stepTrigger(state, { type: 'session.reset' }, DEFAULT_CONFIG)
    expect(r.state).toEqual(createInitialState())
    expect(r.state.paused).toBe(false)
    expect(r.state.pauseReason).toBeNull()
  })

  test('unpauses a failures-paused session and clears the failure count', () => {
    const state = stateIn('idle', { paused: true, pauseReason: 'failures', consecutiveFailures: 3 })
    const r = stepTrigger(state, { type: 'session.reset' }, DEFAULT_CONFIG)
    expect(r.state).toEqual(createInitialState())
    expect(r.state.consecutiveFailures).toBe(0)
  })

  test('from countdown: cancels the countdown, clears the banner, resets everything', () => {
    const r1 = stepTrigger(noLoopGuard(), { type: 'turn.complete', isMainAgent: true, tokens: 210_000, nowMs: T0 }, DEFAULT_CONFIG)
    const r = stepTrigger(r1.state, { type: 'session.reset' }, DEFAULT_CONFIG)
    expect(r.state).toEqual(createInitialState())
    expect(hasType(r.effects, 'cancelCountdown')).toBe(true)
    expect(ofType(r.effects, 'setBanner').some((b) => b.text === null)).toBe(true)
  })

  test('from checking: aborts the check, clears the banner, resets everything', () => {
    const { state } = toChecking()
    const r = stepTrigger(state, { type: 'session.reset' }, DEFAULT_CONFIG)
    expect(r.state).toEqual(createInitialState())
    expect(hasType(r.effects, 'abortCheck')).toBe(true)
    expect(ofType(r.effects, 'setBanner').some((b) => b.text === null)).toBe(true)
  })
})

describe('immutability', () => {
  const deepFreeze = <T>(o: T): T => {
    if (o && typeof o === 'object') {
      Object.freeze(o)
      for (const v of Object.values(o)) deepFreeze(v)
    }
    return o
  }

  test('stepTrigger never mutates the state it is given, across a full triggering history', () => {
    const s0 = noLoopGuard()
    const snap0 = cloneState(s0)
    const r1 = stepTrigger(s0, { type: 'turn.complete', isMainAgent: true, tokens: 210_000, nowMs: T0 }, DEFAULT_CONFIG)
    expect(s0).toEqual(snap0)
    const gen = one(ofType(r1.effects, 'startCountdown'), 'startCountdown').gen
    const snap1 = cloneState(r1.state)
    const r2 = stepTrigger(r1.state, { type: 'countdown.done', gen, nowMs: T0 + 20_000 }, DEFAULT_CONFIG)
    expect(r1.state).toEqual(snap1)
    const checkGen = one(ofType(r2.effects, 'startCheck'), 'startCheck').gen
    const snap2 = cloneState(r2.state)
    const r3 = stepTrigger(r2.state, { type: 'check.result', gen: checkGen, outcome: 'safe', nowMs: T0 + 30_000 }, DEFAULT_CONFIG)
    expect(r2.state).toEqual(snap2)
    expect(r3.state.phase).toBe('compacting')
  })

  test('a deep-frozen input state survives stepTrigger without any in-place mutation', () => {
    const { state, checkGen } = toChecking()
    const frozen = deepFreeze(cloneState(state))
    // Any attempt to mutate the input (or its nested backoff/loopGuard objects) throws here.
    const r = stepTrigger(frozen, { type: 'check.result', gen: checkGen, outcome: 'not-now', nowMs: T0 + 30_000 }, DEFAULT_CONFIG)
    expect(r.state.phase).toBe('idle')
    expect(r.state.backoff).not.toBeNull()
  })

  test('on a state change the returned state shares no mutable structure with the input', () => {
    const state = noLoopGuard({ backoff: { turnsLeft: 2, untilMs: T0 + 60_000 } })
    const before = cloneState(state)
    const r = stepTrigger(state, { type: 'turn.complete', isMainAgent: true, tokens: 210_000, nowMs: T0 + 1_000 }, DEFAULT_CONFIG)
    // Mutating the returned state must not reach back into the input.
    if (r.state.backoff) r.state.backoff.turnsLeft = 99
    expect(state).toEqual(before)
  })
})
