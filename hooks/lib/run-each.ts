// Runs `run` on each item in order, each in its own try. Once one throws, only the items `keep`
// accepts still run (the held prompts' replay: review M4); then the first error is rethrown, so the
// caller's error path reports it once.
export async function runEach<T>(items: readonly T[], run: (item: T) => Promise<void>, keep: (item: T) => boolean): Promise<void> {
  let failed = false
  let first: unknown
  for (const item of items) {
    if (failed && !keep(item)) continue
    try {
      await run(item)
    } catch (err) {
      if (!failed) {
        failed = true
        first = err
      }
    }
  }
  if (failed) throw first
}

// What dispatch (hooks/register.ts) still runs after an effect throws (review M4): the replay (submitUser), whose
// text the stored state no longer holds, the restore of held prompts after a Stop (restoreHeld, docs/deviations.md
// entry 24), which clears state.held just like submitUser, and the wake (submitWake, entry 22), whose flag it has
// cleared. Anything else would be lost silently.
export function keptAfterError(effect: { type: string }): boolean {
  return effect.type === 'submitUser' || effect.type === 'restoreHeld' || effect.type === 'submitWake'
}
