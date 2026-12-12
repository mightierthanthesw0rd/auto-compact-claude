export const LOOP_GUARD_TOKENS = 50_000
export const INJECT_BUDGET_CHARS = 10_000
export const COMPACT_DELAY_MS = 1_000
export const ASK_TAG = '[auto-compact ask]'
export const WAKE_TAG = '[auto-compact wake]'   // the wake after a run (docs/deviations.md entry 22)
export const BANNER_COMPACTING = '*** Auto-compacting: messages will queue ***'

export const bannerCountdown = (seconds: number): string =>
  `*** Auto-compaction in ${seconds}s ***`

// While paused (docs/deviations.md entry 23): past the hard threshold, a reminder toast at every step of this
// many tokens. Equal to LOOP_GUARD_TOKENS today, but a different setting.
export const PAUSED_TOAST_STEP_TOKENS = 50_000

// The band line while paused (entry 23). `cause` names an automatic pause; null for the user's own.
// It does not start with `***`, so it never reads as the countdown or compacting banner.
export const bannerPaused = (cause: string | null): string =>
  cause === null
    ? 'Auto-compact is paused. Run /auto-compact:pause to resume.'
    : `Auto-compact is paused (${cause}). Run /auto-compact:pause to resume.`

// The reminder toast while paused (entry 23), for a reading of `tokens` that reached `step`: the soft threshold,
// the hard threshold, or a step past hard. Numbers are raw, as in `Auto-compacted 212345 -> 18000`.
export const pausedReminder = (tokens: number, step: number, soft: number, hard: number): string => {
  const where =
    step === hard ? `the hard threshold (${hard})`
      : step === soft ? `the soft threshold (${soft})`
        : `${step}, ${step - hard} over the hard threshold (${hard})`
  return `Auto-compact is paused, and the context (${tokens} tokens) is past ${where}. Run /auto-compact:pause to resume.`
}
export const PLUGIN_VERSION = '0.1.0'
