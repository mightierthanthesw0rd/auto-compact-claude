// Tests for core/thresholds.ts: the text of /auto-compact:thresholds and of the
// post-compaction notice.

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'

import { describeTriggerState, formatCompactNotice, formatThresholds } from '../core/thresholds'
import { DEFAULT_CONFIG, createInitialState, normalizeConfig } from '../core/trigger'
import type { TriggerState } from '../core/trigger'
import { CHANGE_VALUE_HINT } from '../claude-code/text'

const idle = (over: Partial<TriggerState> = {}): TriggerState => ({ ...createInitialState(), ...over })

describe('DEFAULT_CONFIG', () => {
  test('equals the defaults in .claude-plugin/plugin.json (the "(default)" marks rely on it)', () => {
    const manifest = JSON.parse(
      readFileSync(new URL('../.claude-plugin/plugin.json', (import.meta as { url: string }).url), 'utf8'),
    ) as { userConfig: Record<string, { default: number }> }
    const fromManifest = Object.fromEntries(Object.entries(manifest.userConfig).map(([k, v]) => [k, v.default]))
    // resumeCommand is set by the adapter, not a user option, so it has no manifest entry.
    const { resumeCommand: _resume, ...numeric } = DEFAULT_CONFIG
    expect(fromManifest).toEqual(numeric)
  })
})

describe('formatThresholds', () => {
  test('all defaults: every option marked (default), distances to both thresholds', () => {
    const text = formatThresholds({ config: normalizeConfig({}), tokens: 150_000, state: idle(), changeHint: CHANGE_VALUE_HINT })
    expect(text.split('\n')).toEqual([
      'Context 150,000 tokens; trigger idle.',
      'Soft threshold: 200,000 tokens (default) — 50,000 to go',
      'Hard threshold: 350,000 tokens (default) — 200,000 to go',
      'Countdown: 20 s (default)',
      'Loop guard: 50,000 tokens (default)',
      'Retry after a not-now: 3 turn ends (default) or 5 minutes (default)',
      'To change a value, run /config and search for "auto-compact". A change reloads the plugin in every open session: it resumes a paused auto-compact and clears the loop guard, any not-now wait and a running countdown.',
    ])
  })

  test('a changed value shows the default for reference; unchanged ones stay marked', () => {
    const text = formatThresholds({
      config: normalizeConfig({ softThreshold: 190_000, retryTurns: 1, retryMinutes: 10, countdownSeconds: 0 }),
      tokens: 0,
      state: idle(),
    })
    expect(text).toContain('Soft threshold: 190,000 tokens (default is 200,000) — 190,000 to go')
    expect(text).toContain('Hard threshold: 350,000 tokens (default) — 350,000 to go')
    expect(text).toContain('Countdown: 0 s (default is 20)')
    expect(text).toContain('Retry after a not-now: 1 turn end (default is 3) or 10 minutes (default is 5)')
  })

  test('a threshold at or below the context size says "passed"', () => {
    const text = formatThresholds({ config: normalizeConfig({}), tokens: 200_000, state: idle() })
    expect(text).toContain('Soft threshold: 200,000 tokens (default) — passed')
    expect(text).toContain('Hard threshold: 350,000 tokens (default) — 150,000 to go')
    const past = formatThresholds({ config: normalizeConfig({}), tokens: 400_000, state: idle() })
    expect(past).toContain('Hard threshold: 350,000 tokens (default) — passed')
  })

  test('an unknown context size says so and shows no distances', () => {
    const text = formatThresholds({ config: normalizeConfig({}), tokens: null, state: idle() })
    expect(text).toContain('Context size unknown')
    expect(text).toContain('Soft threshold: 200,000 tokens (default)\n')
    expect(text).not.toContain('to go')
    expect(text).not.toContain('passed')
  })

  test('warns when the hard threshold is at or below the soft threshold', () => {
    const warn = /Warning: the hard threshold is at or below the soft threshold/
    expect(formatThresholds({ config: normalizeConfig({ softThreshold: 300_000, hardThreshold: 250_000 }), tokens: 1, state: idle() })).toMatch(warn)
    expect(formatThresholds({ config: normalizeConfig({ softThreshold: 250_000, hardThreshold: 250_000 }), tokens: 1, state: idle() })).toMatch(warn)
    expect(formatThresholds({ config: normalizeConfig({}), tokens: 1, state: idle() })).not.toMatch(warn)
  })

  test('without a changeHint the text has no closing line about changing values; with one it is the last line', () => {
    const bare = formatThresholds({ config: normalizeConfig({}), tokens: 1, state: idle() })
    expect(bare).not.toContain('/config')
    expect(bare).not.toContain('To change a value')
    const hinted = formatThresholds({ config: normalizeConfig({}), tokens: 1, state: idle(), changeHint: 'HINT-LINE' })
    expect(hinted.split('\n').at(-1)).toBe('HINT-LINE')
    expect(hinted.split('\n').slice(0, -1).join('\n')).toBe(bare)
  })

  test('names the way to change values and the reload side effect', () => {
    const text = formatThresholds({ config: normalizeConfig({}), tokens: 1, state: idle(), changeHint: CHANGE_VALUE_HINT })
    expect(text).toContain('/config')
    expect(text).toContain('"auto-compact"')
    expect(text).toContain('reloads the plugin in every open session')
    expect(text).toContain('resumes a paused auto-compact')
    expect(text).toContain('clears the loop guard, any not-now wait and a running countdown')
  })

  test('stays short: at most eight lines', () => {
    const text = formatThresholds({ config: normalizeConfig({ softThreshold: 5, hardThreshold: 4 }), tokens: 9, state: idle() })
    expect(text.split('\n').length).toBeLessThanOrEqual(8)
  })
})

describe('describeTriggerState', () => {
  const cfg = normalizeConfig({})
  test('idle', () => {
    expect(describeTriggerState(idle(), cfg)).toBe('idle')
  })
  test('counting down', () => {
    expect(describeTriggerState(idle({ phase: 'countdown' }), cfg)).toBe('counting down to a compaction')
  })
  test('checking', () => {
    expect(describeTriggerState(idle({ phase: 'checking' }), cfg)).toBe('checking whether now is a good moment to compact')
  })
  test('compacting', () => {
    expect(describeTriggerState(idle({ phase: 'compacting' }), cfg)).toBe('compacting')
  })
  test('backing off, with the turn ends left', () => {
    expect(describeTriggerState(idle({ backoff: { turnsLeft: 2, untilMs: 1 } }), cfg)).toBe(
      'backing off after a safety check that did not say safe (next check within 2 turn ends)',
    )
    expect(describeTriggerState(idle({ backoff: { turnsLeft: 1, untilMs: 1 } }), cfg)).toBe(
      'backing off after a safety check that did not say safe (next check within 1 turn end)',
    )
  })
  test('paused by the user, and paused after failures; pause wins over the phase', () => {
    expect(describeTriggerState(idle({ paused: true, pauseReason: 'user' }), cfg)).toBe('paused (/auto-compact:pause to resume)')
    expect(describeTriggerState(idle({ paused: true, pauseReason: 'failures', consecutiveFailures: 3 }), cfg)).toBe(
      'paused after 3 compaction failures (/auto-compact:pause to resume)',
    )
    expect(describeTriggerState(idle({ paused: true, pauseReason: 'user', phase: 'compacting' }), cfg)).toContain('paused')
  })
  test('loop guard set, before its baseline is known', () => {
    expect(describeTriggerState(idle({ loopGuard: { armed: true, baseline: null } }), cfg)).toBe(
      'idle; loop guard set — waits for the first turn end after the compaction',
    )
  })
  test('loop guard holding: names the context size that releases it (baseline + loopGuardTokens)', () => {
    const state = idle({ loopGuard: { armed: true, baseline: 60_000 } })
    expect(describeTriggerState(state, normalizeConfig({ loopGuardTokens: 40_000 }))).toBe(
      'idle; held by the loop guard until the context reaches 100,000 tokens',
    )
  })
  test('a failed compaction waiting for its retry', () => {
    expect(describeTriggerState(idle({ retryWithoutCountdown: true }), cfg)).toBe(
      'idle; will retry a failed compaction at the next turn end at or above the soft threshold',
    )
  })
})

describe('formatThresholds with the loop guard armed', () => {
  test('baseline not set yet: both passed thresholds are marked as held', () => {
    const text = formatThresholds({
      config: normalizeConfig({}),
      tokens: 400_000,
      state: idle({ loopGuard: { armed: true, baseline: null } }),
    })
    expect(text.split('\n').slice(0, 3)).toEqual([
      'Context 400,000 tokens; trigger idle; loop guard set — waits for the first turn end after the compaction.',
      'Soft threshold: 200,000 tokens (default) — passed (held by the loop guard)',
      'Hard threshold: 350,000 tokens (default) — passed (held by the loop guard)',
    ])
  })
  test('baseline set: held below baseline + loopGuardTokens, plain "passed" once past it', () => {
    const state = idle({ loopGuard: { armed: true, baseline: 220_000 } })
    const held = formatThresholds({ config: normalizeConfig({}), tokens: 260_000, state })
    expect(held.split('\n').slice(0, 3)).toEqual([
      'Context 260,000 tokens; trigger idle; held by the loop guard until the context reaches 270,000 tokens.',
      'Soft threshold: 200,000 tokens (default) — passed (held by the loop guard)',
      'Hard threshold: 350,000 tokens (default) — 90,000 to go',
    ])
    const released = formatThresholds({ config: normalizeConfig({}), tokens: 270_000, state })
    expect(released).toContain('Soft threshold: 200,000 tokens (default) — passed\n')
    expect(released).not.toContain('held by the loop guard) ')
  })
  test('a threshold not yet reached keeps its distance while the guard is armed', () => {
    const text = formatThresholds({
      config: normalizeConfig({}),
      tokens: 30_000,
      state: idle({ loopGuard: { armed: true, baseline: 30_000 } }),
    })
    expect(text).toContain('Soft threshold: 200,000 tokens (default) — 170,000 to go')
  })
})


describe('formatCompactNotice', () => {
  test('names the size in thousands, rounded like the countdown banner, and where to see settings', () => {
    expect(formatCompactNotice(312_400, true)).toBe(
      'auto-compact: compacted at 312k tokens; handoff saved (/auto-compact:thresholds for settings)',
    )
    expect(formatCompactNotice(312_600, true)).toContain('compacted at 313k tokens')
  })
  test('without a known size it leaves the figure out', () => {
    expect(formatCompactNotice(null, true)).toBe(
      'auto-compact: compacted; handoff saved (/auto-compact:thresholds for settings)',
    )
  })
  test('says when the handoff file was not saved', () => {
    expect(formatCompactNotice(300_000, false)).toContain('handoff in the new context only, not saved to a file')
  })
})
