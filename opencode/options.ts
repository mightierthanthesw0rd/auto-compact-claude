// Options for the OpenCode adapter, read from the plugin's config entry:
//   { "package": "<path to this folder>", "options": { "softThreshold": 150000, ... } }
// The trigger options keep the Claude Code meanings (see core/trigger.ts); the rest are
// specific to this adapter. Bad or missing values fall back to the defaults.

import { normalizeConfig } from '../core/trigger'
import type { TriggerConfig } from '../core/trigger'

// Defaults from the M2 measurements on a 262,144-token window (soft 57%, hard 76%).
// The server command that pauses and resumes the plugin (registered in plugin.ts), and the
// text the self-pause notice gives for resuming.
export const OC_PAUSE_COMMAND = 'auto-compact-pause'

export const OC_DEFAULT_SOFT = 150_000
export const OC_DEFAULT_HARD = 200_000

export interface OcOptions {
  // Count the model's thinking tokens in the context estimate (default: leave them out).
  includeReasoning: boolean
  // How much recent transcript the safety check reads, in characters. 24,000 is about 8,000
  // tokens: roughly 2 s of prefill at the measured ~5,000 tokens/s, enough to cover the last
  // few steps (the question is whether fresh results are unreported or work is mid-edit),
  // and small enough that the check does not hold the session at its natural break.
  safetyTailChars: number
  // Time limit for the safety check. The tail prefill is ~2 s; the rest is headroom for a
  // model that thinks first (the M2 runs saw 1,000-6,000 thinking tokens, ~10-60 s at ~100
  // tokens/s). A check that times out counts as "no answer" and backs off.
  safetyTimeoutMs: number
  // Time limit for the handoff call. OpenCode sets none on a hook (M2 findings); the longest
  // handoff measured took 131 s.
  handoffTimeoutMs: number
  // Largest handoff prompt, in tokens at 3 characters per token. The window is 262,144; the
  // reply needs room, and the character count is only an estimate.
  promptTokenBudget: number
  // Write the JSON-lines log (default true).
  log: boolean
}

export const OC_DEFAULTS: OcOptions = {
  includeReasoning: false,
  safetyTailChars: 24_000,
  safetyTimeoutMs: 45_000,
  handoffTimeoutMs: 8 * 60_000,
  promptTokenBudget: 235_000,
  log: true,
}

// A timer longer than 2^31-1 ms overflows setTimeout and fires at once, so every call would
// time out immediately; no sensible handoff or check takes an hour.
export const MAX_TIMEOUT_MS = 60 * 60_000

const positive = (v: unknown, fallback: number, max = Infinity): number =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.min(v, max) : fallback

export function resolveOptions(raw: Readonly<Record<string, unknown>> | undefined): {
  trigger: TriggerConfig
  oc: OcOptions
} {
  const src = raw ?? {}
  const trigger = normalizeConfig(src)
  // The two thresholds have OpenCode defaults; a missing or invalid value gets those, not the
  // Claude Code ones that normalizeConfig falls back to.
  const valid = (v: unknown): boolean => typeof v === 'number' && Number.isFinite(v) && v >= 1
  if (!valid(src.softThreshold)) trigger.softThreshold = OC_DEFAULT_SOFT
  if (!valid(src.hardThreshold)) trigger.hardThreshold = OC_DEFAULT_HARD
  // No countdown banner on OpenCode: there is no TUI part, so the check starts at once.
  trigger.countdownSeconds = 0
  trigger.resumeCommand = `/${OC_PAUSE_COMMAND}`
  return {
    trigger,
    oc: {
      includeReasoning: src.includeReasoning === true,
      safetyTailChars: positive(src.safetyTailChars, OC_DEFAULTS.safetyTailChars),
      safetyTimeoutMs: positive(src.safetyTimeoutMs, OC_DEFAULTS.safetyTimeoutMs, MAX_TIMEOUT_MS),
      handoffTimeoutMs: positive(src.handoffTimeoutMs, OC_DEFAULTS.handoffTimeoutMs, MAX_TIMEOUT_MS),
      promptTokenBudget: positive(src.promptTokenBudget, OC_DEFAULTS.promptTokenBudget),
      log: src.log !== false,
    },
  }
}
