import { atom, read, update } from 'claude-code'
import type {
  EngineInterface,
  ModelForkResult,
  Register,
  SessionCompactInput,
  SessionCompactResult,
  SessionInfo,
  SessionMessage,
} from 'claude-code'

import {
  buildFallbackPointerMessage,
  buildHandoffMessage,
  buildHandoffPrompt,
  extractTrailing,
  isValidHandoff,
  planRotation,
  splitHandoffReply,
} from './lib/handoff'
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
} from './lib/log'
import { HANDOFF_PROMPT_TEMPLATE } from './lib/prompts'
import type { TriggerConfig } from './lib/trigger'
import { normalizeConfig } from './lib/trigger'

// Host adapter for the auto-compact plugin (v1.0.0 redesign).
//
// The host requires `$` to be passed only to functions declared at the top level of
// this file, and every `$.env.get(...)` call to spell its env-var name as an inline
// string literal. Keep all `$` helpers top-level here and keep pure logic in hooks/lib/.

export const PLUGIN_VERSION = '0.3.0'
export const SAFETY_CHECK_TIMEOUT_MS = 30_000
export const HANDOFF_TIMEOUT_MS = 240_000
export const PAUSE_COMMAND = 'auto-compact:pause'

const GIT_TIMEOUT_MS = 5_000
const WRITING_BANNER = 'auto-compact: writing the handoff…'

type Api = EngineInterface
type CompactNext = (e: SessionCompactInput) => Promise<SessionCompactResult>

const bannerAtom = atom({ plugin: 'auto-compact', key: 'banner' } as const, null)

let cfg: TriggerConfig = normalizeConfig({})
let loadId = '0000'
let interactive = true
let cwd = ''
let perTurnCompactions = 0
let compactCallSeq = 0
let ownCompactActive = false
let ownCompactSawCompaction = false

const joinPath = (dir: string, name: string): string => `${dir.replace(/\/+$/, '')}/${name}`

const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err))

const formatTokens = (tokens: number): string =>
  String(Math.round(tokens)).replace(/\B(?=(\d{3})+(?!\d))/g, ',')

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
): Promise<void> {
  if (handoffDir === null) {
    debug($, () =>
      formatCompactFilesLine(loadId, callId, {
        rotation: 'skipped',
        handoff: 'skipped',
        rules: 'skipped',
      }),
    )
    return
  }

  let rotation: 'ok' | 'skipped' | 'error' = 'skipped'
  let handoff: 'ok' | 'skipped' | 'error' = 'skipped'
  let rules: 'written' | 'kept' | 'skipped' | 'error' = 'kept'
  let ioError: string | undefined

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
    ioError = `rotation: ${errMsg(err)}`
  }

  try {
    await $.fs.write(joinPath(handoffDir, 'handoff.md'), part1)
    handoff = 'ok'
  } catch (err) {
    handoff = 'error'
    ioError = ioError === undefined ? `handoff: ${errMsg(err)}` : `${ioError}; handoff: ${errMsg(err)}`
  }

  if (part2Usable && part2 !== null) {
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
}

async function runFallback(
  $: Api,
  e: SessionCompactInput,
  next: CompactNext,
  callId: string,
  reason: string,
  knownInfo: SessionInfo | null,
): Promise<SessionCompactResult> {
  const res = await next(e)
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
  perTurnCompactions += 1
  if (ownCompactActive) ownCompactSawCompaction = true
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
    return next(e)
  }

  if (perTurnCompactions >= 1) {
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
    if (handoffDir !== null) {
      try {
        existingRules = await $.fs.read(joinPath(handoffDir, 'session-rules.md'))
      } catch {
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
      return await runFallback($, e, next, callId, failReason, info)
    }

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
      return await runFallback($, e, next, callId, 'invalid-handoff', info)
    }

    await persistHandoffFiles($, callId, handoffDir, split.part1, split.part2, split.part2Usable)

    const finalRules = split.part2Usable && split.part2 !== null ? split.part2 : existingRules
    const handoffMsg: SessionMessage = buildHandoffMessage({
      now,
      trigger: promptTrigger,
      tokens: tokensLabel,
      handoffText: split.part1,
      sessionRulesText: finalRules,
      paths: { handoffDir, transcriptPath },
    })
    const out: SessionMessage[] = [handoffMsg, ...trailing.midTurnSuffix]
    perTurnCompactions += 1
    if (ownCompactActive) ownCompactSawCompaction = true
    debug($, () =>
      formatCompactReturnLine(loadId, callId, {
        kind: 'handoff',
        messages: out.length,
        nextResult: 'none',
        pointerAdded: false,
      }),
    )
    return { messages: out }
  } catch (err) {
    return await runFallback($, e, next, callId, `error: ${errMsg(err)}`, info)
  } finally {
    await setBanner($, null)
  }
}

export const register: Register = (on, options) => {
  cfg = normalizeConfig(options)
  loadId = Math.random().toString(16).slice(2, 6).padEnd(4, '0')
  interactive = true
  cwd = ''
  perTurnCompactions = 0
  compactCallSeq = 0
  ownCompactActive = false
  ownCompactSawCompaction = false

  on('session.start', ($, e, next) => {
    interactive = e.isInteractive
    cwd = e.cwd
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

  on('turn.start', (_$, e, next) => {
    if (e.agentId === undefined) perTurnCompactions = 0
    return next(e)
  })

  on('turn.complete', (_$, e, next) => {
    if (e.agentId === undefined) perTurnCompactions = 0
    return next(e)
  })

  on('session.compact', ($, e, next) => handleSessionCompact($, e, next).catch(() => next(e)))

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (!(await active($))) return next(e)
    const banner = await read($, bannerAtom)
    if (e.props.hasSurvey || banner === null) return next(e)

    const { Box, Text } = $.ui.resolve(e)
    const band = h(Box, { flexDirection: 'column' }, h(Text, { color: 'warning' }, banner))
    return band !== null && typeof band === 'object' ? band : next(e)
  })
}
