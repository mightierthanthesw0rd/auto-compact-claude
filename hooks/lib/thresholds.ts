// Text for the `/auto-compact:thresholds` command and for the post-compaction notice.
//
// Pure functions, no host globals: the adapter (hooks/register.ts) reads the live values
// (options in effect, context size, trigger state) and passes them in; the strings come
// out ready to show. Kept separate so the wording can be unit-tested.

import { DEFAULT_CONFIG, tokensInK } from './trigger'
import type { TriggerConfig, TriggerState } from './trigger'

const group = (n: number): string => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ',')

const plural = (n: number, one: string, many: string): string => `${group(n)} ${n === 1 ? one : many}`

// "(default)" when the value in effect is the manifest default, else the default for reference.
const defaultMark = (value: number, def: number): string =>
  value === def ? '(default)' : `(default is ${group(def)})`

// The trigger's state in words. Pause wins: it stops a new countdown or check from
// starting, whatever the phase was when it was set. When idle, the reason it is not
// acting is named: the loop guard, a backoff or a pending retry.
export function describeTriggerState(state: TriggerState, config: TriggerConfig): string {
  if (state.paused) {
    return state.pauseReason === 'failures'
      ? `paused after ${state.consecutiveFailures} compaction failures (/auto-compact:pause to resume)`
      : 'paused (/auto-compact:pause to resume)'
  }
  switch (state.phase) {
    case 'countdown':
      return 'counting down to a compaction'
    case 'checking':
      return 'checking whether now is a good moment to compact'
    case 'compacting':
      return 'compacting'
    case 'idle':
      if (state.loopGuard.armed) {
        return state.loopGuard.baseline === null
          ? 'idle; loop guard set — waits for the first turn end after the compaction'
          : `idle; held by the loop guard until the context reaches ${group(state.loopGuard.baseline + config.loopGuardTokens)} tokens`
      }
      if (state.backoff !== null) {
        return `backing off after a safety check that did not say safe (next check within ${plural(state.backoff.turnsLeft, 'turn end', 'turn ends')})`
      }
      if (state.retryWithoutCountdown) {
        return 'idle; will retry a failed compaction at the next turn end at or above the soft threshold'
      }
      return 'idle'
  }
}

// How far the context is from a threshold. A passed threshold does not start a
// compaction while the loop guard holds, and the text says so.
const distance = (tokens: number | null, threshold: number, state: TriggerState, config: TriggerConfig): string => {
  if (tokens === null) return ''
  if (tokens < threshold) return ` — ${group(threshold - tokens)} to go`
  const guard = state.loopGuard
  const held = guard.armed && (guard.baseline === null || tokens < guard.baseline + config.loopGuardTokens)
  return held ? ' — passed (held by the loop guard)' : ' — passed'
}

export interface ThresholdsView {
  // The options in effect (the module's normalized config).
  config: TriggerConfig
  // The context size now, or null when it could not be read.
  tokens: number | null
  state: TriggerState
  // The manifest defaults; tests can pass their own. Defaults to DEFAULT_CONFIG, which
  // a test keeps equal to .claude-plugin/plugin.json.
  defaults?: TriggerConfig
}

export function formatThresholds(view: ThresholdsView): string {
  const { config: c, tokens, state } = view
  const d = view.defaults ?? DEFAULT_CONFIG
  const lines: string[] = []

  lines.push(
    `Auto-compact: context ${tokens === null ? 'size unknown' : `${group(tokens)} tokens`}; trigger ${describeTriggerState(state, c)}.`,
  )
  lines.push(
    `Soft threshold: ${group(c.softThreshold)} tokens ${defaultMark(c.softThreshold, d.softThreshold)}${distance(tokens, c.softThreshold, state, c)}`,
  )
  lines.push(
    `Hard threshold: ${group(c.hardThreshold)} tokens ${defaultMark(c.hardThreshold, d.hardThreshold)}${distance(tokens, c.hardThreshold, state, c)}`,
  )
  lines.push(`Countdown: ${group(c.countdownSeconds)} s ${defaultMark(c.countdownSeconds, d.countdownSeconds)}`)
  lines.push(`Loop guard: ${group(c.loopGuardTokens)} tokens ${defaultMark(c.loopGuardTokens, d.loopGuardTokens)}`)
  lines.push(
    `Retry after a not-now: ${plural(c.retryTurns, 'turn end', 'turn ends')} ${defaultMark(c.retryTurns, d.retryTurns)}` +
      ` or ${plural(c.retryMinutes, 'minute', 'minutes')} ${defaultMark(c.retryMinutes, d.retryMinutes)}`,
  )
  if (c.hardThreshold <= c.softThreshold) {
    lines.push(
      'Warning: the hard threshold is at or below the soft threshold, so every auto-compaction skips the safety check and any not-now wait.',
    )
  }
  lines.push(
    'To change a value, run /config and search for "auto-compact". A change reloads the plugin in every open session: it resumes a paused auto-compact and clears the loop guard, any not-now wait and a running countdown.',
  )
  return lines.join('\n')
}

// The line shown in the band above the prompt after the plugin's own trigger compacted
// and the handoff stood. `tokens` is the context size the trigger decided on (null when
// unknown); `handoffSaved` is whether the handoff file was written to disk.
export function formatCompactNotice(tokens: number | null, handoffSaved: boolean): string {
  const at = tokens === null ? 'compacted' : `compacted at ${tokensInK(tokens)}k tokens`
  const saved = handoffSaved ? 'handoff saved' : 'handoff in the new context only, not saved to a file'
  return `auto-compact: ${at}; ${saved} (/auto-compact:thresholds for settings)`
}
