import { atom, read, update } from 'claude-code'
import type {
  EngineInterface,
  ModelForkResult,
  Register,
  SessionCompactInput,
  SessionCompactResult,
  SessionInfo,
  SessionMessage,
  Timer,
} from 'claude-code'

import {
  buildFallbackPointerMessage,
  buildHandoffMessage,
  buildHandoffPrompt,
  extractTrailing,
  isValidHandoff,
  parseSafetyVerdict,
  planRotation,
  splitHandoffReply,
} from '../core/handoff'
import {
  formatCompactEntryLine,
  formatCompactFilesLine,
  formatCompactForkLine,
  formatCompactGatherLine,
  formatCompactPrecomputeLine,
  formatCompactReturnLine,
  formatCompactUsageLine,
  formatLoadLine,
  formatTestOverrideLine,
  formatTriggerCheckEndLine,
  formatTriggerCheckStartLine,
  formatTriggerCommandLine,
  formatTriggerCountdownLine,
  formatTriggerLoopGuardLine,
  formatTriggerPauseLine,
  formatTriggerResetLine,
  formatTriggerStateLine,
} from '../core/log'
import { HANDOFF_PROMPT_TEMPLATE, SAFETY_CHECK_PROMPT_TEMPLATE } from '../core/prompts'
import { formatCompactNotice, formatThresholds } from '../core/thresholds'
import type { TriggerConfig, TriggerEffect, TriggerEvent, TriggerState } from '../core/trigger'
import { createInitialState, normalizeConfig, stepTrigger } from '../core/trigger'
import { CHANGE_VALUE_HINT, INSTRUCTIONS_FILE } from './text'

// Host adapter for the auto-compact plugin (v1.0.0 redesign).
//
// The host requires `$` to be passed only to functions declared at the top level of
// this file, and every `$.env.get(...)` call to spell its env-var name as an inline
// string literal. Keep all `$` helpers top-level here and keep pure logic in core/.

export const PLUGIN_VERSION = '1.2.0'
export const SAFETY_CHECK_TIMEOUT_MS = 30_000
export const HANDOFF_TIMEOUT_MS = 240_000
export const COMPACT_LAUNCH_DELAY_MS = 1_000
export const PAUSE_COMMAND = 'auto-compact:pause'
export const THRESHOLDS_COMMAND = 'auto-compact:thresholds'

const GIT_TIMEOUT_MS = 5_000
const WRITING_BANNER = 'auto-compact: writing the handoff…'

type Api = EngineInterface
type CompactNext = (e: SessionCompactInput) => Promise<SessionCompactResult>

const bannerAtom = atom({ plugin: 'auto-compact', key: 'banner' } as const, null)
// The one-line notice shown after the plugin's own trigger compacted and its handoff stood.
const noticeAtom = atom({ plugin: 'auto-compact', key: 'notice' } as const, null)

// The trigger config with this adapter's resume command (shown in the self-pause notice).
const configFrom = (options: Readonly<Record<string, unknown>> | undefined): TriggerConfig => ({
  ...normalizeConfig(options),
  resumeCommand: `/${PAUSE_COMMAND}`,
})

let cfg: TriggerConfig = configFrom({})
let loadId = '0000'
let interactive = true
let cwd = ''
let perTurnCompactions = 0
let compactCallSeq = 0
let ownCompactActive = false
let ownCompactSawCompaction = false
let ownCompactAborted = false
// The context size the trigger decided on when it launched the plugin's own compaction,
// for the notice (null when no own compaction is running).
let ownCompactDecidedTokens: number | null = null
let triggerBannerText: string | null = null

let triggerState: TriggerState = createInitialState()
let countdownTimer: Timer | null = null
let countdownMeta: { seconds: number; gen: number; tokens: number } | null = null
let compactDelayTimer: Timer | null = null
let checkAbort: AbortController | null = null
let checkTimer: Timer | null = null

const joinPath = (dir: string, name: string): string => `${dir.replace(/\/+$/, '')}/${name}`

const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err))

const formatTokens = (tokens: number): string =>
  String(Math.round(tokens)).replace(/\B(?=(\d{3})+(?!\d))/g, ',')

const pausedLine = (state: TriggerState): string | null => {
  if (!state.paused) return null
  if (state.pauseReason === 'failures') {
    return `auto-compact: paused after ${state.consecutiveFailures} compaction failures (/auto-compact:pause to resume)`
  }
  return 'auto-compact: paused (/auto-compact:pause to resume)'
}

const getPluginRoot = (): string => {
  try {
    const metaUrl = (import.meta as { url?: unknown }).url
    if (typeof metaUrl === 'string' && metaUrl !== '') {
      return new URL('..', metaUrl).pathname.replace(/\/+$/, '') || '/'
    }
  } catch {
    // Fall through to 'unknown'.
  }
  return 'unknown'
}

function debug($: Api, line: () => string): void {
  try {
    $.ui.log(line(), { to: 'debug' })
  } catch {
    // Debug logging must never break hook execution.
  }
}

function safeToast($: Api, text: string): void {
  try {
    $.ui.toast(text)
  } catch {
    // Toasts are best-effort.
  }
}

async function setBanner($: Api, text: string | null): Promise<void> {
  try {
    await update($, bannerAtom, () => text)
  } catch {
    // UI state updates are best-effort.
  }
}

async function setNotice($: Api, text: string | null): Promise<void> {
  try {
    await update($, noticeAtom, () => text)
  } catch {
    // UI state updates are best-effort.
  }
}

// Reads the atom rather than a module flag: the atom survives a hot reload and the
// module's variables do not, so a notice written before a reload is still cleared.
async function clearNotice($: Api): Promise<void> {
  try {
    if ((await read($, noticeAtom)) !== null) await setNotice($, null)
  } catch {
    // UI state updates are best-effort.
  }
}

// Re-evaluated on every hook call (never cached): a headless session can attach a
// surface later, and a detached surface can go away.
async function active($: Api): Promise<boolean> {
  if (interactive) return true
  try {
    return (await $.session.surfaces()).length > 0
  } catch {
    return false
  }
}

async function safeSessionInfo($: Api): Promise<SessionInfo | null> {
  try {
    return await $.session.info()
  } catch {
    return null
  }
}

// --- Path 1: trigger effect runner -------------------------------------------------

function cancelCountdownSilent(): void {
  if (countdownTimer !== null) {
    try {
      countdownTimer.cancel()
    } catch {
      // Ignore cancel errors.
    }
    countdownTimer = null
  }
  countdownMeta = null
}

function cancelCountdownAndLog($: Api): void {
  const meta = countdownMeta
  cancelCountdownSilent()
  if (meta !== null) {
    debug($, () =>
      formatTriggerCountdownLine(loadId, {
        action: 'cancel',
        seconds: meta.seconds,
        gen: meta.gen,
        tokens: meta.tokens,
      }),
    )
  }
}

function abortSafetyCheck(): void {
  if (checkTimer !== null) {
    try {
      checkTimer.cancel()
    } catch {
      // Ignore cancel errors.
    }
    checkTimer = null
  }
  if (checkAbort !== null) {
    try {
      checkAbort.abort()
    } catch {
      // Ignore abort errors.
    }
    checkAbort = null
  }
}

async function onCountdownDone($: Api, gen: number): Promise<void> {
  try {
    if (countdownMeta !== null && countdownMeta.gen === gen) {
      const meta = countdownMeta
      countdownTimer = null
      countdownMeta = null
      debug($, () =>
        formatTriggerCountdownLine(loadId, {
          action: 'done',
          seconds: meta.seconds,
          gen: meta.gen,
          tokens: meta.tokens,
        }),
      )
    }
    const nowMs = await $.clock.now()
    await dispatchTrigger($, { type: 'countdown.done', gen, nowMs })
  } catch {
    // Timer callbacks must not produce unhandled rejections.
  }
}

async function runSafetyCheck($: Api, gen: number): Promise<void> {
  abortSafetyCheck()
  const startedMs = await $.clock.now().catch(() => 0)
  try {
    let timeoutMs = SAFETY_CHECK_TIMEOUT_MS
    const rawTimeout = await $.env.get('AUTO_COMPACT_TEST_CHECK_TIMEOUT_MS')
    if (rawTimeout !== undefined && rawTimeout !== '') {
      const parsed = Number.parseInt(rawTimeout, 10)
      if (Number.isFinite(parsed) && parsed > 0) {
        timeoutMs = parsed
        debug($, () =>
          formatTestOverrideLine(loadId, 'AUTO_COMPACT_TEST_CHECK_TIMEOUT_MS', String(parsed)),
        )
      }
    }

    // Abort early if superseded while reading env.
    if (triggerState.phase !== 'checking' || triggerState.checkGen !== gen) return

    debug($, () => formatTriggerCheckStartLine(loadId, { gen, timeoutMs }))

    const ac = new AbortController()
    checkAbort = ac
    let timedOut = false
    const timer = $.clock.after(timeoutMs, () => {
      timedOut = true
      ac.abort()
    })
    checkTimer = timer

    const forkStartedMs = await $.clock.now()
    let forkResult: ModelForkResult
    try {
      // Never pass `effort` here: leaving effort unset preserves prompt-cache hits.
      forkResult = await $.model.fork({ prompt: SAFETY_CHECK_PROMPT_TEMPLATE }, { signal: ac.signal })
    } finally {
      timer.cancel()
      if (checkTimer === timer) checkTimer = null
      if (checkAbort === ac) checkAbort = null
    }
    const elapsedMs = Math.max(0, (await $.clock.now()) - forkStartedMs)
    const outputTokens = 'usage' in forkResult ? forkResult.usage.output_tokens : null

    let outcome: 'safe' | 'not-now' | 'no-answer'
    let reason: string
    let raw: string | undefined

    if (!forkResult.isAnswered) {
      outcome = 'no-answer'
      reason = forkResult.reason === 'aborted' && timedOut ? 'timeout' : forkResult.reason
    } else {
      const forceVerdict = await $.env.get('AUTO_COMPACT_TEST_FORCE_VERDICT')
      if (forceVerdict === 'not-now') {
        debug($, () => formatTestOverrideLine(loadId, 'AUTO_COMPACT_TEST_FORCE_VERDICT', forceVerdict))
        outcome = 'not-now'
        reason = 'forced by AUTO_COMPACT_TEST_FORCE_VERDICT'
      } else {
        const verdict = parseSafetyVerdict(forkResult.text)
        if (verdict.kind === 'safe') {
          outcome = 'safe'
          reason = 'safe'
        } else if (verdict.kind === 'not-now') {
          outcome = 'not-now'
          reason = verdict.reason
        } else {
          outcome = 'no-answer'
          reason = 'unparseable'
          raw = verdict.raw
        }
      }
    }

    debug($, () =>
      formatTriggerCheckEndLine(loadId, {
        gen,
        result: outcome,
        reason,
        ms: elapsedMs,
        outputTokens,
        raw,
      }),
    )

    const nowMs = await $.clock.now()
    await dispatchTrigger($, { type: 'check.result', gen, outcome, reason, nowMs })
  } catch (err) {
    const nowMs = await $.clock.now().catch(() => startedMs)
    const elapsedMs = Math.max(0, nowMs - startedMs)
    const reason = `error: ${errMsg(err)}`
    debug($, () =>
      formatTriggerCheckEndLine(loadId, {
        gen,
        result: 'no-answer',
        reason,
        ms: elapsedMs,
        outputTokens: null,
      }),
    )
    await dispatchTrigger($, { type: 'check.result', gen, outcome: 'no-answer', reason, nowMs }).catch(
      () => undefined,
    )
  }
}

function cancelCompactDelaySilent(): boolean {
  if (compactDelayTimer !== null) {
    try {
      compactDelayTimer.cancel()
    } catch {
      // Ignore cancel errors.
    }
    compactDelayTimer = null
    return true
  }
  return false
}

async function runCompactCommand($: Api): Promise<void> {
  ownCompactActive = true
  ownCompactSawCompaction = false
  ownCompactAborted = false
  ownCompactDecidedTokens = triggerState.lastTokens
  let refused = false
  let detail: string | undefined
  try {
    const out = await $.command.run({ command: 'compact' })
    if (typeof out.exitCode === 'number' && out.exitCode !== 0) {
      refused = true
      detail = out.text?.trim() || `exitCode ${out.exitCode}`
    } else if (!ownCompactSawCompaction) {
      detail = out.text?.trim() || 'no compaction observed'
    }
  } catch (err) {
    refused = true
    detail = errMsg(err)
  } finally {
    ownCompactActive = false
    ownCompactDecidedTokens = null
  }

  const compacted = ownCompactSawCompaction
  const aborted = ownCompactAborted
  ownCompactSawCompaction = false
  ownCompactAborted = false

  if (compacted) {
    debug($, () =>
      formatTriggerCommandLine(loadId, {
        result: 'ran',
        failures: triggerState.consecutiveFailures,
      }),
    )
    await dispatchTrigger($, { type: 'command.finished', compacted: true, refused: false })
    return
  }

  if (aborted) {
    await dispatchTrigger($, {
      type: 'command.finished',
      compacted: false,
      refused: false,
      aborted: true,
      detail,
    })
    debug($, () =>
      formatTriggerCommandLine(loadId, {
        result: 'aborted',
        failures: triggerState.consecutiveFailures,
        detail,
      }),
    )
    return
  }

  await dispatchTrigger($, { type: 'command.finished', compacted: false, refused, detail })
  debug($, () =>
    formatTriggerCommandLine(loadId, {
      result: refused ? 'refused' : 'no-compaction',
      failures: triggerState.consecutiveFailures,
      detail,
    }),
  )
}

async function runTriggerEffect($: Api, effect: TriggerEffect): Promise<void> {
  switch (effect.type) {
    case 'startCountdown': {
      cancelCountdownSilent()
      countdownMeta = { seconds: effect.seconds, gen: effect.gen, tokens: effect.tokens }
      debug($, () =>
        formatTriggerCountdownLine(loadId, {
          action: 'start',
          seconds: effect.seconds,
          gen: effect.gen,
          tokens: effect.tokens,
        }),
      )
      countdownTimer = $.clock.after(effect.seconds * 1000, () => {
        void onCountdownDone($, effect.gen)
      })
      return
    }
    case 'cancelCountdown':
      cancelCountdownAndLog($)
      return
    case 'startCheck':
      void runSafetyCheck($, effect.gen)
      return
    case 'abortCheck':
      abortSafetyCheck()
      return
    case 'runCompact':
      // Always issue $.command.run from a timer after the current hook settles:
      // the host rejects $.command.run while a turn-awaited hook (e.g. turn.complete)
      // is still pending (host-facts row 10).
      cancelCompactDelaySilent()
      compactDelayTimer = $.clock.after(COMPACT_LAUNCH_DELAY_MS, () => {
        compactDelayTimer = null
        if (triggerState.phase !== 'compacting' || triggerState.paused) return
        void runCompactCommand($)
      })
      return
    case 'setBanner':
      triggerBannerText = effect.text
      await setBanner($, effect.text)
      return
    case 'toast':
      safeToast($, effect.text)
      return
    case 'logState':
      debug($, () =>
        formatTriggerStateLine(loadId, {
          from: effect.from,
          to: effect.to,
          event: effect.event,
          tokens: effect.tokens,
          backoff: effect.backoffTurns,
        }),
      )
      return
    case 'logLoopGuard':
      debug($, () =>
        formatTriggerLoopGuardLine(loadId, {
          action: effect.action,
          tokens: effect.tokens,
          baseline: effect.baseline,
          guard: effect.loopGuardTokens,
        }),
      )
      return
  }
}

async function dispatchTrigger($: Api, event: TriggerEvent): Promise<void> {
  const prevPaused = triggerState.paused
  const step = stepTrigger(triggerState, event, cfg)
  triggerState = step.state
  if (!prevPaused && triggerState.paused && triggerState.pauseReason === 'failures') {
    debug($, () =>
      formatTriggerPauseLine(loadId, {
        action: 'self-paused',
        failures: triggerState.consecutiveFailures,
      }),
    )
  }
  for (const effect of step.effects) {
    await runTriggerEffect($, effect)
  }
}

// --- Path 2: compaction handoff ----------------------------------------------------

async function gatherGit($: Api, workdir: string): Promise<{ text: string; ok: boolean }> {
  try {
    const status =
      workdir !== ''
        ? await $.process.run(['git', 'status', '--short', '--branch'], {
            cwd: workdir,
            timeoutMs: GIT_TIMEOUT_MS,
          })
        : await $.process.run(['git', 'status', '--short', '--branch'], { timeoutMs: GIT_TIMEOUT_MS })
    const log =
      workdir !== ''
        ? await $.process.run(['git', 'log', '-1', '--oneline'], { cwd: workdir, timeoutMs: GIT_TIMEOUT_MS })
        : await $.process.run(['git', 'log', '-1', '--oneline'], { timeoutMs: GIT_TIMEOUT_MS })
    if (status.exitCode === 0 && log.exitCode === 0) {
      const parts = [status.stdout.trim(), log.stdout.trim()].filter((p) => p !== '')
      return { text: parts.join('\n') || '(clean)', ok: true }
    }
    const detail = (status.exitCode !== 0 ? status.stderr : log.stderr).trim() || `exit ${status.exitCode}/${log.exitCode}`
    return { text: `[unverified: git failed: ${detail}]`, ok: false }
  } catch (err) {
    return { text: `[unverified: git failed: ${errMsg(err)}]`, ok: false }
  }
}

async function persistHandoffFiles(
  $: Api,
  callId: string,
  handoffDir: string | null,
  part1: string,
  part2: string | null,
  part2Usable: boolean,
  rulesReadable: boolean,
  rulesReadError: string | undefined,
): Promise<{ handoffSaved: boolean; rulesSaved: boolean }> {
  if (handoffDir === null) {
    debug($, () =>
      formatCompactFilesLine(loadId, callId, {
        rotation: 'skipped',
        handoff: 'skipped',
        rules: 'skipped',
      }),
    )
    return { handoffSaved: false, rulesSaved: false }
  }

  let rotation: 'ok' | 'skipped' | 'error' = 'skipped'
  let handoff: 'ok' | 'skipped' | 'error' = 'skipped'
  let rules: 'written' | 'kept' | 'skipped' | 'error' = rulesReadable ? 'kept' : 'error'
  let ioError: string | undefined =
    rulesReadError !== undefined ? `read rules: ${rulesReadError}` : undefined

  try {
    if (await $.fs.exists(handoffDir)) {
      const entries = await $.fs.list(handoffDir)
      const moves = planRotation(
        handoffDir,
        entries.map((entry) => entry.name),
      )
      for (const move of moves) {
        await $.fs.rename(move.from, move.to)
      }
      rotation = 'ok'
    }
  } catch (err) {
    rotation = 'error'
    ioError = ioError === undefined ? `rotation: ${errMsg(err)}` : `${ioError}; rotation: ${errMsg(err)}`
  }

  if (rotation !== 'error') {
    try {
      await $.fs.write(joinPath(handoffDir, 'handoff.md'), part1)
      handoff = 'ok'
    } catch (err) {
      handoff = 'error'
      ioError = ioError === undefined ? `handoff: ${errMsg(err)}` : `${ioError}; handoff: ${errMsg(err)}`
    }
  }

  if (rulesReadable && part2Usable && part2 !== null) {
    try {
      await $.fs.write(joinPath(handoffDir, 'session-rules.md'), part2)
      rules = 'written'
    } catch (err) {
      rules = 'error'
      ioError = ioError === undefined ? `rules: ${errMsg(err)}` : `${ioError}; rules: ${errMsg(err)}`
    }
  }

  debug($, () =>
    formatCompactFilesLine(loadId, callId, {
      rotation,
      handoff,
      rules,
      error: ioError,
    }),
  )
  if (ioError !== undefined) {
    safeToast($, 'auto-compact: handoff succeeded, but saving files failed')
  }
  return {
    handoffSaved: handoff === 'ok',
    rulesSaved: rulesReadable && rules !== 'error',
  }
}

async function runFallback(
  $: Api,
  e: SessionCompactInput,
  next: CompactNext,
  callId: string,
  reason: string,
  knownInfo: SessionInfo | null,
): Promise<SessionCompactResult> {
  let res: SessionCompactResult
  try {
    res = await next(e)
  } catch (err) {
    debug($, () =>
      formatCompactReturnLine(loadId, callId, {
        kind: 'fallback',
        messages: 0,
        reason,
        nextResult: 'rejected',
        pointerAdded: false,
      }),
    )
    throw err
  }
  if (typeof res.skip === 'string') {
    debug($, () =>
      formatCompactReturnLine(loadId, callId, {
        kind: 'fallback',
        messages: 0,
        reason,
        nextResult: 'skip',
        pointerAdded: false,
      }),
    )
    return res
  }

  const info = knownInfo ?? (await safeSessionInfo($))
  const handoffDir = info?.scratchpadDir ? joinPath(info.scratchpadDir, 'auto-compact') : null
  const transcriptPath = info?.transcriptPath ?? 'unknown'
  let lastHandoffMtimeIso: string | null = null
  if (handoffDir !== null) {
    try {
      const st = await $.fs.stat(joinPath(handoffDir, 'handoff.md'))
      if (st.kind === 'file' && Number.isFinite(st.mtimeMs) && st.mtimeMs > 0) {
        lastHandoffMtimeIso = new Date(st.mtimeMs).toISOString()
      }
    } catch {
      // No prior handoff on disk.
    }
  }

  const pointerMsg: SessionMessage = buildFallbackPointerMessage({
    reason,
    handoffDir,
    lastHandoffMtimeIso,
    transcriptPath,
  })
  const messages: SessionMessage[] = [...res.messages, pointerMsg]
  safeToast($, `auto-compact: handoff failed (${reason}); used built-in compaction`)
  if (e.trigger === 'auto') perTurnCompactions += 1
  if (ownCompactActive) ownCompactSawCompaction = true
  cancelCompactDelaySilent()
  await dispatchTrigger($, { type: 'compact.completed' })
  debug($, () =>
    formatCompactReturnLine(loadId, callId, {
      kind: 'fallback',
      messages: messages.length,
      reason,
      nextResult: 'compacted',
      pointerAdded: true,
    }),
  )
  return { ...res, messages }
}

async function handleSessionCompact(
  $: Api,
  e: SessionCompactInput,
  next: CompactNext,
): Promise<SessionCompactResult> {
  compactCallSeq += 1
  const callId = String(compactCallSeq)
  const hasAgent = e.agentId !== undefined
  const precompute = e.trigger === 'precompute'
  const present = await active($)

  // Every compaction of the main conversation (typed /compact included) starts by
  // clearing the notice, so the band never describes an earlier compaction.
  if (!hasAgent && !precompute) await clearNotice($)

  if (hasAgent) {
    debug($, () =>
      formatCompactEntryLine(loadId, callId, {
        trigger: e.trigger,
        ownCompact: ownCompactActive,
        hasAgent,
        precompute,
        present,
        turnCount: perTurnCompactions,
        path: 'agent-passthrough',
      }),
    )
    return next(e)
  }

  if (e.trigger === 'precompute') {
    debug($, () =>
      formatCompactEntryLine(loadId, callId, {
        trigger: e.trigger,
        ownCompact: ownCompactActive,
        hasAgent,
        precompute,
        present,
        turnCount: perTurnCompactions,
        path: 'precompute-skip',
      }),
    )
    debug($, () => formatCompactPrecomputeLine(loadId, callId, 'skip'))
    return { skip: 'precompute' }
  }

  if (!present) {
    debug($, () =>
      formatCompactEntryLine(loadId, callId, {
        trigger: e.trigger,
        ownCompact: ownCompactActive,
        hasAgent,
        precompute,
        present,
        turnCount: perTurnCompactions,
        path: 'no-surface-passthrough',
      }),
    )
    const res = await next(e)
    if (typeof res.skip !== 'string') {
      if (e.trigger === 'auto') perTurnCompactions += 1
      if (ownCompactActive) ownCompactSawCompaction = true
      cancelCompactDelaySilent()
      await dispatchTrigger($, { type: 'compact.completed' })
    }
    return res
  }

  if (e.trigger === 'auto' && perTurnCompactions >= 1) {
    debug($, () =>
      formatCompactEntryLine(loadId, callId, {
        trigger: e.trigger,
        ownCompact: ownCompactActive,
        hasAgent,
        precompute,
        present,
        turnCount: perTurnCompactions,
        path: 'loop-guard-fallback',
      }),
    )
    return runFallback($, e, next, callId, 'mid-turn-loop-guard', null)
  }

  debug($, () =>
    formatCompactEntryLine(loadId, callId, {
      trigger: e.trigger,
      ownCompact: ownCompactActive,
      hasAgent,
      precompute,
      present,
      turnCount: perTurnCompactions,
      path: 'fork',
    }),
  )

  const promptTrigger = e.trigger
  let info: SessionInfo | null = null
  let fallbackReason: string | null = null
  await setBanner($, WRITING_BANNER)
  try {
    info = await safeSessionInfo($)
    const handoffDir = info?.scratchpadDir ? joinPath(info.scratchpadDir, 'auto-compact') : null
    const transcriptPath = info?.transcriptPath ?? 'unknown'

    let tokensLabel = 'unknown'
    try {
      const usage = await $.session.usage()
      const tokens = usage.context.tokens
      if (typeof tokens === 'number' && Number.isFinite(tokens)) {
        tokensLabel = formatTokens(tokens)
        debug($, () => formatCompactUsageLine(loadId, callId, { status: 'ok', tokens }))
      } else {
        debug($, () => formatCompactUsageLine(loadId, callId, { status: 'unavailable', tokens: null }))
      }
    } catch (err) {
      debug($, () =>
        formatCompactUsageLine(loadId, callId, { status: 'error', tokens: null, error: errMsg(err) }),
      )
    }

    let existingRules = ''
    let rulesReadable = true
    let rulesReadError: string | undefined
    if (handoffDir !== null) {
      const rulesPath = joinPath(handoffDir, 'session-rules.md')
      try {
        if (await $.fs.exists(rulesPath)) {
          existingRules = await $.fs.read(rulesPath)
        }
      } catch (err) {
        rulesReadable = false
        rulesReadError = errMsg(err)
        existingRules = ''
      }
    }

    const git = await gatherGit($, cwd)
    const now = new Date(await $.clock.now()).toISOString()
    const trailing = extractTrailing(e.messages)

    debug($, () =>
      formatCompactGatherLine(loadId, callId, {
        hasScratchpad: handoffDir !== null,
        rulesChars: existingRules.length,
        git: git.ok ? 'ok' : 'failed',
        unseenCount: trailing.unseenCount,
        unseenChars: trailing.unseenChars,
        unseenCut: trailing.unseenTruncated,
        suffixCount: trailing.midTurnSuffix.length,
        toolResultCount: trailing.toolResultCount,
      }),
    )

    const prompt = buildHandoffPrompt(HANDOFF_PROMPT_TEMPLATE, {
      now,
      tokens: tokensLabel,
      trigger: promptTrigger,
      focus: e.instructions,
      unseenText: trailing.unseenText,
      unseenTruncated: trailing.unseenTruncated,
      sessionRules: existingRules,
      git: git.text,
      instructionsFile: INSTRUCTIONS_FILE,
    })

    let handoffTimeoutMs = HANDOFF_TIMEOUT_MS
    const rawTimeout = await $.env.get('AUTO_COMPACT_TEST_HANDOFF_TIMEOUT_MS')
    if (rawTimeout !== undefined && rawTimeout !== '') {
      const parsed = Number.parseInt(rawTimeout, 10)
      if (Number.isFinite(parsed) && parsed > 0) {
        handoffTimeoutMs = parsed
        debug($, () =>
          formatTestOverrideLine(loadId, 'AUTO_COMPACT_TEST_HANDOFF_TIMEOUT_MS', String(parsed)),
        )
      }
    }

    const ac = new AbortController()
    let timedOut = false
    const timer = $.clock.after(handoffTimeoutMs, () => {
      timedOut = true
      ac.abort()
    })
    const startedMs = await $.clock.now()
    let forkResult: ModelForkResult
    try {
      // Never pass `effort` here: leaving effort unset preserves prompt-cache hits.
      forkResult = await $.model.fork({ prompt }, { signal: ac.signal })
    } finally {
      timer.cancel()
    }
    const elapsedMs = Math.max(0, (await $.clock.now()) - startedMs)

    const externalAbort = !forkResult.isAnswered && forkResult.reason === 'aborted' && !timedOut
    const forceReply = await $.env.get('AUTO_COMPACT_TEST_FORCE_REPLY')
    if (!externalAbort && (forceReply === 'not-handoff' || forceReply === 'empty')) {
      debug($, () => formatTestOverrideLine(loadId, 'AUTO_COMPACT_TEST_FORCE_REPLY', forceReply))
      if (forkResult.isAnswered) {
        if (forceReply === 'not-handoff') {
          forkResult = { ...forkResult, text: 'not a handoff' }
        } else {
          forkResult = { isAnswered: false, reason: 'empty-reply', usage: forkResult.usage }
        }
      }
    }

    const outputTokens = 'usage' in forkResult ? forkResult.usage.output_tokens : null

    if (externalAbort) {
      if (ownCompactActive) ownCompactAborted = true
      debug($, () =>
        formatCompactForkLine(loadId, callId, {
          ms: elapsedMs,
          result: 'aborted',
          abortBy: 'external',
          replyChars: 0,
          outputTokens,
          delimiterFound: false,
          part1Chars: 0,
          part2Chars: 0,
          part2Usable: false,
          validHandoff: false,
        }),
      )
      debug($, () =>
        formatCompactReturnLine(loadId, callId, {
          kind: 'skip-aborted',
          messages: 0,
          reason: 'external-abort',
          nextResult: 'none',
          pointerAdded: false,
        }),
      )
      return { skip: 'aborted' }
    }

    if (!forkResult.isAnswered) {
      const abortBy = forkResult.reason === 'aborted' && timedOut ? 'timer' : 'none'
      const failReason = forkResult.reason === 'aborted' && timedOut ? 'handoff-timeout' : forkResult.reason
      debug($, () =>
        formatCompactForkLine(loadId, callId, {
          ms: elapsedMs,
          result: forkResult.reason,
          abortBy,
          replyChars: 0,
          outputTokens,
          delimiterFound: false,
          part1Chars: 0,
          part2Chars: 0,
          part2Usable: false,
          validHandoff: false,
        }),
      )
      fallbackReason = failReason
    } else {
      const split = splitHandoffReply(forkResult.text)
      const valid = isValidHandoff(split.part1)
      debug($, () =>
        formatCompactForkLine(loadId, callId, {
          ms: elapsedMs,
          result: 'answered',
          abortBy: 'none',
          replyChars: forkResult.text.length,
          outputTokens,
          delimiterFound: split.delimiterFound,
          part1Chars: split.part1.length,
          part2Chars: split.part2?.length ?? 0,
          part2Usable: split.part2Usable,
          validHandoff: valid,
        }),
      )

      if (!valid) {
        fallbackReason = 'invalid-handoff'
      } else {
        const persisted = await persistHandoffFiles(
          $,
          callId,
          handoffDir,
          split.part1,
          split.part2,
          split.part2Usable,
          rulesReadable,
          rulesReadError,
        )

        const finalRules =
          rulesReadable && split.part2Usable && split.part2 !== null ? split.part2 : existingRules
        const handoffMsg: SessionMessage = buildHandoffMessage({
          now,
          trigger: promptTrigger,
          tokens: tokensLabel,
          handoffText: split.part1,
          sessionRulesText: finalRules,
          paths: { handoffDir, transcriptPath },
          handoffSaved: persisted.handoffSaved,
          rulesSaved: persisted.rulesSaved,
        })
        const out: SessionMessage[] = [handoffMsg, ...trailing.midTurnSuffix]
        if (e.trigger === 'auto') perTurnCompactions += 1
        if (ownCompactActive) ownCompactSawCompaction = true
        cancelCompactDelaySilent()
        await dispatchTrigger($, { type: 'compact.completed' })
        debug($, () =>
          formatCompactReturnLine(loadId, callId, {
            kind: 'handoff',
            messages: out.length,
            nextResult: 'none',
            pointerAdded: false,
          }),
        )
        // The notice is set here, as the last step before the handoff is returned, and
        // only when the plugin's own trigger started this compaction: nothing after this
        // point can still fall back to the built-in summary, and a queued prompt's
        // turn.start cannot arrive before it.
        if (ownCompactActive) {
          await setNotice($, formatCompactNotice(ownCompactDecidedTokens, persisted.handoffSaved))
        }
        return { messages: out }
      }
    }
  } catch (err) {
    fallbackReason = `error: ${errMsg(err)}`
  } finally {
    await setBanner($, triggerBannerText)
  }

  return await runFallback($, e, next, callId, fallbackReason ?? 'unknown', info)
}

// --- Registration ------------------------------------------------------------------

export const register: Register = (on, options) => {
  cancelCountdownSilent()
  cancelCompactDelaySilent()
  abortSafetyCheck()
  cfg = configFrom(options)
  loadId = Math.random().toString(16).slice(2, 6).padEnd(4, '0')
  interactive = true
  cwd = ''
  perTurnCompactions = 0
  compactCallSeq = 0
  ownCompactActive = false
  ownCompactSawCompaction = false
  ownCompactAborted = false
  ownCompactDecidedTokens = null
  triggerBannerText = null
  triggerState = createInitialState()

  on('session.start', async ($, e, next) => {
    interactive = e.isInteractive
    cwd = e.cwd
    if (triggerState.phase === 'idle') {
      triggerBannerText = null
      await setBanner($, null)
    }
    // A stale notice can survive a hot reload in the atom store: this load has no notice.
    await setNotice($, null)
    debug($, () =>
      formatLoadLine(loadId, {
        version: PLUGIN_VERSION,
        root: getPluginRoot(),
        surface: e.surface,
        soft: cfg.softThreshold,
        hard: cfg.hardThreshold,
        retryTurns: cfg.retryTurns,
        retryMinutes: cfg.retryMinutes,
        countdownSeconds: cfg.countdownSeconds,
        loopGuardTokens: cfg.loopGuardTokens,
      }),
    )
    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      perTurnCompactions = 0
      await clearNotice($)
      if (await active($)) {
        try {
          if (cancelCompactDelaySilent() && triggerState.phase === 'compacting') {
            await dispatchTrigger($, {
              type: 'command.finished',
              compacted: false,
              refused: false,
              aborted: true,
              detail: 'cancelled before launch by turn.start',
            })
          }
          await dispatchTrigger($, { type: 'turn.start', isMainAgent: true })
        } catch {
          // Never break host turn.start.
        }
      }
    }
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    if (e.agentId === undefined) {
      perTurnCompactions = 0
      if (await active($)) {
        try {
          let tokens: number | undefined
          try {
            const usage = await $.session.usage()
            tokens = usage.context.tokens
          } catch {
            tokens = undefined
          }
          const nowMs = await $.clock.now()
          await dispatchTrigger($, {
            type: 'turn.complete',
            isMainAgent: true,
            tokens,
            nowMs,
          })
        } catch {
          // Never break host turn.complete.
        }
      }
    }
    return next(e)
  })

  on('session.compact', ($, e, next) => {
    let nextCalled = false
    const guardedNext: CompactNext = (input) => {
      nextCalled = true
      return next(input)
    }
    return handleSessionCompact($, e, guardedNext).catch((err) => {
      if (nextCalled) throw err
      nextCalled = true
      return next(e)
    })
  })

  on('command.run', { command: PAUSE_COMMAND }, async ($, e, next) => {
    if (!(await active($))) return next(e)
    const cancelledPendingCompact = cancelCompactDelaySilent()
    await dispatchTrigger($, { type: 'pause.toggle' })
    if (cancelledPendingCompact && triggerState.phase === 'compacting') {
      await dispatchTrigger($, {
        type: 'command.finished',
        compacted: false,
        refused: false,
        aborted: true,
        detail: 'cancelled before launch by pause.toggle',
      })
    }
    debug($, () =>
      formatTriggerPauseLine(loadId, {
        action: triggerState.paused ? 'paused' : 'resumed',
        failures: triggerState.consecutiveFailures,
      }),
    )
    return {
      isTextDisplayOnly: true,
      text: triggerState.paused ? 'Auto-compact paused' : 'Auto-compact resumed',
    }
  })

  on('command.run', { command: THRESHOLDS_COMMAND }, async ($, e, next) => {
    if (!(await active($))) return next(e)
    let tokens: number | null = null
    try {
      const usage = await $.session.usage()
      const raw = usage.context.tokens
      if (typeof raw === 'number' && Number.isFinite(raw)) tokens = raw
    } catch {
      tokens = null
    }
    return { isTextDisplayOnly: true, text: formatThresholds({ config: cfg, tokens, state: triggerState, changeHint: CHANGE_VALUE_HINT }) }
  })

  on('session.end', async ($, e, next) => {
    try {
      if (e.reason === 'clear' || e.reason === 'resume') {
        const wasPaused = triggerState.paused
        perTurnCompactions = 0
        cancelCompactDelaySilent()
        debug($, () => formatTriggerResetLine(loadId, { reason: e.reason, wasPaused }))
        await dispatchTrigger($, { type: 'session.reset' })
        await clearNotice($)
      } else if (e.reason === 'unload') {
        const wasPaused = triggerState.paused
        cancelCountdownAndLog($)
        cancelCompactDelaySilent()
        abortSafetyCheck()
        triggerBannerText = null
        await setBanner($, null)
        await clearNotice($)
        debug($, () => formatTriggerResetLine(loadId, { reason: 'unload', wasPaused }))
      }
    } catch {
      // Never break host session.end.
    }
    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (!(await active($))) return next(e)
    const banner = await read($, bannerAtom)
    const paused = pausedLine(triggerState)
    const notice = await read($, noticeAtom)
    if (e.props.hasSurvey || (banner === null && paused === null && notice === null)) return next(e)

    const { Box, Text } = $.ui.resolve(e)
    const rows: unknown[] = []
    if (banner !== null) rows.push(h(Text, { color: 'warning' }, banner))
    if (paused !== null) rows.push(h(Text, { color: 'warning' }, paused))
    if (notice !== null) rows.push(h(Text, { color: 'success' }, notice))
    const band = h(Box, { flexDirection: 'column' }, ...rows)
    return band !== null && typeof band === 'object' ? band : next(e)
  })
}
