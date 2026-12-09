export const LOOP_GUARD_TOKENS = 50_000
export const INJECT_BUDGET_CHARS = 10_000
export const COMPACT_DELAY_MS = 1_000
export const ASK_TAG = '[auto-compact ask]'
export const WAKE_TAG = '[auto-compact wake]'   // the wake after a run (docs/deviations.md entry 22)
export const BANNER_COMPACTING = '*** Auto-compacting: messages will queue ***'

export const bannerCountdown = (seconds: number): string =>
  `*** Auto-compaction in ${seconds}s ***`
export const PLUGIN_VERSION = '0.1.0'
