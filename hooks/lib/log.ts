// Debug log line formatters for the auto-compact plugin (v1.0.0).
//
// == Debug Log Schema ==
//
// Every line starts with the common prefix:
//
//   [auto-compact] load=<loadId> event=<eventName>
//
// `loadId` names one load of the plugin (one session). Path 2 lines (everything under
// `compact.*`, one per compaction call) also carry `call=<callId>` right after the event
// name, so a single compaction run can be followed end to end.
//
// Rules for every formatter:
// - One line, space-separated single-token `key=value` pairs, in the field order shown.
// - Values are never quoted and never contain whitespace: every whitespace run (including
//   newlines and CRs) collapses to `_`. `null` and `undefined` render as `-`; booleans
//   render as `true`/`false`.
// - Free-text values (`reason`, `raw`, `detail`, `error`) are additionally capped at 200
//   chars, after collapsing.
// - User prompt text is never logged: callers pass counts, names, durations and short
//   derived strings only, never message bodies.
// - Field keys intentionally avoid the substring "token" (case-insensitive) because
//   Claude Code's debug-log scrubber redacts any `key=value` whose key contains it.
//
// Events and fields (formatters in hooks/lib/log.ts):
//
// Path 1 (load-level, no callId):
//   load                    event=load
//                           version, root, surface, soft, hard, retryTurns,
//                           retryMinutes, countdownSeconds, loopGuard
//   test.override           event=test.override       env, value
//   trigger.state           event=trigger.state       from, to, cause (the triggering
//                           event name), ctx, backoff
//   trigger.loop_guard      event=trigger.loop_guard  action (baseline|held), ctx,
//                           baseline, guard
//   trigger.countdown       event=trigger.countdown   action (start|done|cancel), seconds,
//                           gen, ctx
//   trigger.check.start     event=trigger.check.start gen, timeoutMs
//   trigger.check.end       event=trigger.check.end   gen, result (safe|not-now|
//                           no-answer), reason (<=200), ms, out, raw (<=200,
//                           only when the check produced one)
//   trigger.command         event=trigger.command     result (ran|refused|no-compaction),
//                           failures, detail (<=200, optional)
//   trigger.pause           event=trigger.pause       action (paused|resumed|self-paused),
//                           failures
//   trigger.reset           event=trigger.reset       reason (<=200), wasPaused
//
// Path 2 (per compaction call, carries callId):
//   compact.entry           event=compact.entry       trigger, ownCompact, hasAgent,
//                           precompute, present, turnCount, path (agent-passthrough|
//                           precompute-skip|no-surface-passthrough|loop-guard-fallback|
//                           fork)
//   compact.precompute      event=compact.precompute  action (skip)
//   compact.usage           event=compact.usage       status (ok|unavailable|error),
//                           ctx, error (<=200, optional)
//   compact.gather          event=compact.gather      hasScratchpad, rulesChars, git
//                           (ok|failed), unseenCount, unseenChars, unseenCut, suffixCount,
//                           toolResultCount
//   compact.fork            event=compact.fork        ms, result, abortBy (none|timer|
//                           external), replyChars, out, delimiterFound,
//                           part1Chars, part2Chars, part2Usable, validHandoff
//   compact.files           event=compact.files       rotation (ok|skipped|error), handoff
//                           (ok|skipped|error), rules (written|kept|skipped|error),
//                           error (<=200, optional)
//   compact.return          event=compact.return      kind (handoff|fallback|skip-aborted),
//                           messages, reason (<=200, optional), nextResult (compacted|
//                           skip|rejected|none), pointerAdded
//
// Pure module: no host globals, no `$`, no imports (tests/log.test.ts).

// Free-text fields (reason, raw, detail, error) never grow past this.
const MAX_TEXT_CHARS = 200

type Val = string | number | boolean | null | undefined

// One token: whitespace runs (newlines and CRs included) collapse to `_`.
const singleToken = (value: string): string => value.replace(/\s+/g, '_')

// A free-text value: one token, capped.
const text = (value: string): string => singleToken(value).slice(0, MAX_TEXT_CHARS)

// Any value as one token.
const val = (x: Val): string => {
  if (x === null || x === undefined) return '-'
  if (typeof x === 'boolean') return x ? 'true' : 'false'
  if (typeof x === 'number') return String(x)
  return singleToken(x)
}

type Pair = readonly [string, Val]

const join = (loadId: string, event: string, callId: string | null, pairs: readonly Pair[]): string => {
  const head = `[auto-compact] load=${singleToken(loadId)} event=${singleToken(event)}`
  const call = callId === null ? '' : ` call=${singleToken(callId)}`
  const rest = pairs.length === 0 ? '' : ` ${pairs.map(([k, x]) => `${k}=${val(x)}`).join(' ')}`
  return `${head}${call}${rest}`
}

// --- Path 1: load-level lines ------------------------------------------------------

export function formatLoadLine(
  loadId: string,
  fields: {
    version: string
    root: string
    surface: string | null
    soft: number
    hard: number
    retryTurns: number
    retryMinutes: number
    countdownSeconds: number
    loopGuardTokens: number
  },
): string {
  return join(loadId, 'load', null, [
    ['version', fields.version],
    ['root', fields.root],
    ['surface', fields.surface],
    ['soft', fields.soft],
    ['hard', fields.hard],
    ['retryTurns', fields.retryTurns],
    ['retryMinutes', fields.retryMinutes],
    ['countdownSeconds', fields.countdownSeconds],
    ['loopGuard', fields.loopGuardTokens],
  ])
}

export function formatTestOverrideLine(loadId: string, env: string, value: string): string {
  return join(loadId, 'test.override', null, [
    ['env', env],
    ['value', value],
  ])
}

export function formatTriggerStateLine(
  loadId: string,
  fields: {
    from: string
    to: string
    event: string
    tokens: number | null
    backoff: number | null
  },
): string {
  return join(loadId, 'trigger.state', null, [
    ['from', fields.from],
    ['to', fields.to],
    ['cause', fields.event],
    ['ctx', fields.tokens],
    ['backoff', fields.backoff],
  ])
}

export function formatTriggerLoopGuardLine(
  loadId: string,
  fields: {
    action: 'baseline' | 'held'
    tokens: number
    baseline: number
    guard: number
  },
): string {
  return join(loadId, 'trigger.loop_guard', null, [
    ['action', fields.action],
    ['ctx', fields.tokens],
    ['baseline', fields.baseline],
    ['guard', fields.guard],
  ])
}

export function formatTriggerCountdownLine(
  loadId: string,
  fields: {
    action: 'start' | 'done' | 'cancel'
    seconds: number
    gen: number
    tokens: number | null
  },
): string {
  return join(loadId, 'trigger.countdown', null, [
    ['action', fields.action],
    ['seconds', fields.seconds],
    ['gen', fields.gen],
    ['ctx', fields.tokens],
  ])
}

export function formatTriggerCheckStartLine(loadId: string, fields: { gen: number; timeoutMs: number }): string {
  return join(loadId, 'trigger.check.start', null, [
    ['gen', fields.gen],
    ['timeoutMs', fields.timeoutMs],
  ])
}

export function formatTriggerCheckEndLine(
  loadId: string,
  fields: {
    gen: number
    result: 'safe' | 'not-now' | 'no-answer'
    reason: string
    ms: number
    outputTokens: number | null
    raw?: string
  },
): string {
  const pairs: Pair[] = [
    ['gen', fields.gen],
    ['result', fields.result],
    ['reason', text(fields.reason)],
    ['ms', fields.ms],
    ['out', fields.outputTokens],
  ]
  if (fields.raw !== undefined) pairs.push(['raw', text(fields.raw)])
  return join(loadId, 'trigger.check.end', null, pairs)
}

export function formatTriggerCommandLine(
  loadId: string,
  fields: {
    result: 'ran' | 'aborted' | 'refused' | 'no-compaction'
    failures: number
    detail?: string
  },
): string {
  const pairs: Pair[] = [
    ['result', fields.result],
    ['failures', fields.failures],
  ]
  if (fields.detail !== undefined) pairs.push(['detail', text(fields.detail)])
  return join(loadId, 'trigger.command', null, pairs)
}

export function formatTriggerPauseLine(
  loadId: string,
  fields: {
    action: 'paused' | 'resumed' | 'self-paused'
    failures: number
  },
): string {
  return join(loadId, 'trigger.pause', null, [
    ['action', fields.action],
    ['failures', fields.failures],
  ])
}

export function formatTriggerResetLine(loadId: string, fields: { reason: string; wasPaused: boolean }): string {
  return join(loadId, 'trigger.reset', null, [
    ['reason', text(fields.reason)],
    ['wasPaused', fields.wasPaused],
  ])
}

// --- Path 2: per-compaction-call lines ----------------------------------------------

export function formatCompactEntryLine(
  loadId: string,
  callId: string,
  fields: {
    trigger: string
    ownCompact: boolean
    hasAgent: boolean
    precompute: boolean
    present: boolean
    turnCount: number
    path: 'agent-passthrough' | 'precompute-skip' | 'no-surface-passthrough' | 'loop-guard-fallback' | 'fork'
  },
): string {
  return join(loadId, 'compact.entry', callId, [
    ['trigger', fields.trigger],
    ['ownCompact', fields.ownCompact],
    ['hasAgent', fields.hasAgent],
    ['precompute', fields.precompute],
    ['present', fields.present],
    ['turnCount', fields.turnCount],
    ['path', fields.path],
  ])
}

export function formatCompactPrecomputeLine(loadId: string, callId: string, action: 'skip'): string {
  return join(loadId, 'compact.precompute', callId, [['action', action]])
}

export function formatCompactUsageLine(
  loadId: string,
  callId: string,
  fields: {
    status: 'ok' | 'unavailable' | 'error'
    tokens: number | null
    error?: string
  },
): string {
  const pairs: Pair[] = [
    ['status', fields.status],
    ['ctx', fields.tokens],
  ]
  if (fields.error !== undefined) pairs.push(['error', text(fields.error)])
  return join(loadId, 'compact.usage', callId, pairs)
}

export function formatCompactGatherLine(
  loadId: string,
  callId: string,
  fields: {
    hasScratchpad: boolean
    rulesChars: number
    git: 'ok' | 'failed'
    unseenCount: number
    unseenChars: number
    unseenCut: boolean
    suffixCount: number
    toolResultCount: number
  },
): string {
  return join(loadId, 'compact.gather', callId, [
    ['hasScratchpad', fields.hasScratchpad],
    ['rulesChars', fields.rulesChars],
    ['git', fields.git],
    ['unseenCount', fields.unseenCount],
    ['unseenChars', fields.unseenChars],
    ['unseenCut', fields.unseenCut],
    ['suffixCount', fields.suffixCount],
    ['toolResultCount', fields.toolResultCount],
  ])
}

export function formatCompactForkLine(
  loadId: string,
  callId: string,
  fields: {
    ms: number
    result: string
    abortBy: 'none' | 'timer' | 'external'
    replyChars: number
    outputTokens: number | null
    delimiterFound: boolean
    part1Chars: number
    part2Chars: number
    part2Usable: boolean
    validHandoff: boolean
  },
): string {
  return join(loadId, 'compact.fork', callId, [
    ['ms', fields.ms],
    ['result', fields.result],
    ['abortBy', fields.abortBy],
    ['replyChars', fields.replyChars],
    ['out', fields.outputTokens],
    ['delimiterFound', fields.delimiterFound],
    ['part1Chars', fields.part1Chars],
    ['part2Chars', fields.part2Chars],
    ['part2Usable', fields.part2Usable],
    ['validHandoff', fields.validHandoff],
  ])
}

export function formatCompactFilesLine(
  loadId: string,
  callId: string,
  fields: {
    rotation: 'ok' | 'skipped' | 'error'
    handoff: 'ok' | 'skipped' | 'error'
    rules: 'written' | 'kept' | 'skipped' | 'error'
    error?: string
  },
): string {
  const pairs: Pair[] = [
    ['rotation', fields.rotation],
    ['handoff', fields.handoff],
    ['rules', fields.rules],
  ]
  if (fields.error !== undefined) pairs.push(['error', text(fields.error)])
  return join(loadId, 'compact.files', callId, pairs)
}

export function formatCompactReturnLine(
  loadId: string,
  callId: string,
  fields: {
    kind: 'handoff' | 'fallback' | 'skip-aborted'
    messages: number
    reason?: string
    nextResult: 'compacted' | 'skip' | 'rejected' | 'none'
    pointerAdded: boolean
  },
): string {
  const pairs: Pair[] = [
    ['kind', fields.kind],
    ['messages', fields.messages],
  ]
  if (fields.reason !== undefined) pairs.push(['reason', text(fields.reason)])
  pairs.push(['nextResult', fields.nextResult])
  pairs.push(['pointerAdded', fields.pointerAdded])
  return join(loadId, 'compact.return', callId, pairs)
}