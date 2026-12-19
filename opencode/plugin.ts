// OpenCode server-plugin adapter for auto-compact.
//
// Watches each session's context size and compacts at two thresholds, writing a handoff in
// place of OpenCode's own summary. The decisions (backoff, loop guard, self-pause) come from
// core/trigger.ts; the handoff prompt, reply parsing and file rotation from core/handoff.ts.
// This file is the glue to OpenCode's plugin API. See opencode/README.md for the design notes
// and the OpenCode versions it was measured on (2.5.1 and 2.6.4).

import { execFile } from 'node:child_process'

import {
  buildHandoffPrompt,
  parseSafetyVerdict,
} from '../core/handoff'
import { HANDOFF_PROMPT_TEMPLATE, SAFETY_CHECK_PROMPT_TEMPLATE } from '../core/prompts'
import type { TriggerConfig, TriggerEffect, TriggerEvent, TriggerState } from '../core/trigger'
import { createInitialState, stepTrigger } from '../core/trigger'
import { appendLog, persistHandoff, readRules, sessionDir } from './files'
import type { Env } from './files'
import { CHARS_PER_TOKEN, measureContext, messagesOf } from './measure'
import type { Measurement } from './measure'
import { OC_PAUSE_COMMAND, resolveOptions } from './options'
import type { OcOptions } from './options'
import { buildSummary, parseHandoffReply } from './reply'
import {
  estimateTokens,
  fitTranscript,
  joinTranscript,
  renderHookMessages,
  renderSessionMessages,
  tailTranscript,
} from './transcript'
import type {
  CommandInvocation,
  CompactionHookEvent,
  IdleHookEvent,
  ModelRef,
  ModelRequestHookEvent,
  PluginContext,
  PluginEvent,
  PromptHookEvent,
  Registration,
  StepHookEvent,
} from './types'

export const PLUGIN_ID = 'auto-compact'
export const PLUGIN_VERSION = '1.2.0'
export const INSTRUCTIONS_FILE = 'AGENTS.md'
export const RULES_ENTRY_KEY = 'auto-compact-session-rules'
export const PAUSE_COMMAND = OC_PAUSE_COMMAND

// A compaction we asked for that has not finished after this long is given up on, so a lost
// event cannot keep the trigger busy forever.
const COMPACT_STUCK_MS = 10 * 60_000
const GIT_TIMEOUT_MS = 5_000
const SAFETY_TOOL_RESULT_CAP = 1_500

export interface Deps {
  now?: () => number
  env?: () => Env
  home?: string
  git?: (cwd: string) => Promise<string>
  warn?: (line: string) => void
}

export interface SessionState {
  id: string
  directory: string
  trigger: TriggerState
  // ONE flag shared by the step hook and the step.ended event. Set synchronously when either
  // decides to compact; cleared by the next primary model.request or by a failed or aborted
  // compaction. NOT cleared by compaction.ended alone (it races the hook re-fire).
  pending: boolean
  // We asked for a compaction and it has not ended or failed yet (labels the handoff).
  ownRequested: boolean
  compactInFlight: boolean
  requestedAt: number
  ownIds: Set<string>
  lastStartedInput: string | undefined
  checkAbort: AbortController | null
  model: ModelRef | undefined
  compactionModelKey: string | undefined
  lastTokens: number | null
  stepHooks: number
  compactions: number
}

type Delivery = 'steer' | 'queue'

const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err))
const formatTokens = (n: number): string => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
const modelKey = (m: ModelRef | undefined): string =>
  m === undefined ? 'unknown' : `${m.providerID}/${m.id}${m.variant !== undefined ? `:${m.variant}` : ''}`
const stripSlash = (p: string): string => p.replace(/\/+$/, '')

export type Timed<T> = { kind: 'ok'; value: T } | { kind: 'timeout' } | { kind: 'aborted' }

// The plugin API gives generate.text no timeout and no abort signal, so the call is raced
// against a timer (and an optional abort). The losing call keeps running in the server.
export function withTimeout<T>(promise: Promise<T>, ms: number, signal?: AbortSignal): Promise<Timed<T>> {
  return new Promise((resolve, reject) => {
    let done = false
    const finish = (r: Timed<T>): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolve(r)
    }
    const onAbort = (): void => finish({ kind: 'aborted' })
    const timer = setTimeout(() => finish({ kind: 'timeout' }), ms)
    if (signal?.aborted === true) onAbort()
    else signal?.addEventListener('abort', onAbort)
    promise.then(
      (value) => finish({ kind: 'ok', value }),
      (err) => {
        if (done) return // the race is already over; the late failure is dropped
        done = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        reject(err)
      },
    )
  })
}

const defaultGit = (cwd: string): Promise<string> => {
  const run = (args: string[]): Promise<string> =>
    new Promise((resolve, reject) => {
      execFile('git', args, { cwd, timeout: GIT_TIMEOUT_MS }, (err: Error | null, stdout: string, stderr: string) => {
        if (err !== null) reject(new Error(stderr.trim() || err.message))
        else resolve(stdout.trim())
      })
    })
  return Promise.all([run(['status', '--short', '--branch']), run(['log', '-1', '--oneline'])]).then(
    ([status, log]) => [status, log].filter((p) => p !== '').join('\n') || '(clean)',
    (err: unknown) => `[unverified: git failed: ${errMsg(err)}]`,
  )
}

const versionAtLeast = (version: string | undefined, major: number, minor: number): boolean => {
  const m = /^(\d+)\.(\d+)/.exec(version ?? '')
  if (m === null) return false
  const a = Number(m[1])
  const b = Number(m[2])
  return a > major || (a === major && b >= minor)
}

const promptText = (prompt: unknown): string => {
  if (typeof prompt === 'string') return prompt
  if (Array.isArray(prompt)) {
    return prompt
      .map((p) => (typeof p === 'string' ? p : typeof (p as { text?: unknown })?.text === 'string' ? (p as { text: string }).text : ''))
      .join(' ')
  }
  if (prompt !== null && typeof prompt === 'object' && typeof (prompt as { text?: unknown }).text === 'string') {
    return (prompt as { text: string }).text
  }
  return ''
}

export interface PluginHandle {
  cleanup: () => Promise<void>
  // For tests: the per-session state, or undefined when the session was not looked up or is
  // out of scope.
  state: (sessionID: string) => SessionState | null | undefined
  config: TriggerConfig
  options: OcOptions
}

export async function createPlugin(ctx: PluginContext, deps: Deps = {}): Promise<PluginHandle> {
  const now = deps.now ?? ((): number => Date.now())
  const env = deps.env ?? ((): Env => process.env)
  const { trigger: cfg, oc } = resolveOptions(ctx.options)
  const gitStatus = deps.git ?? defaultGit
  const warnOut = deps.warn ?? ((line: string): void => console.warn(line))
  const controller = new AbortController()
  const registrations: Registration[] = []

  // ---- logging ----
  const log = (ev: string, fields: Record<string, unknown> = {}, level: 'info' | 'warn' = 'info'): void => {
    const line = JSON.stringify({ ts: new Date(now()).toISOString(), ev, ...fields })
    if (oc.log) appendLog(env(), line, deps.home)
    if (level === 'warn') warnOut(`[auto-compact] ${line}`)
  }

  // ---- per-session state, with one scope lookup per session ----
  const states = new Map<string, SessionState | null>()
  const lookups = new Map<string, Promise<SessionState | null>>()

  const doLookup = async (sessionID: string): Promise<SessionState | null> => {
    let info
    try {
      info = await ctx.session.get({ sessionID })
    } catch (err) {
      // Not cached: the next call tries again.
      log('scope.lookup-failed', { sessionID, error: errMsg(err) })
      return null
    }
    const directory = info.location?.directory
    if (info.parentID !== undefined && info.parentID !== null) {
      states.set(sessionID, null)
      log('scope.skip', { sessionID, why: 'child-session', parentID: info.parentID })
      return null
    }
    if (directory === undefined || stripSlash(directory) !== stripSlash(ctx.location.directory)) {
      states.set(sessionID, null)
      log('scope.skip', { sessionID, why: 'other-location', directory: directory ?? null })
      return null
    }
    const st: SessionState = {
      id: sessionID,
      directory,
      trigger: createInitialState(),
      pending: false,
      ownRequested: false,
      compactInFlight: false,
      requestedAt: 0,
      ownIds: new Set(),
      lastStartedInput: undefined,
      checkAbort: null,
      model: info.model,
      compactionModelKey: undefined,
      lastTokens: null,
      stepHooks: 0,
      compactions: 0,
    }
    try {
      if ((await ctx.storage.get(`paused:${sessionID}`)) === true) {
        st.trigger = { ...st.trigger, paused: true, pauseReason: 'user' }
      }
    } catch (err) {
      log('storage.read-failed', { sessionID, error: errMsg(err) })
    }
    states.set(sessionID, st)
    log('scope.in', { sessionID, directory, title: info.title ?? null, paused: st.trigger.paused })
    return st
  }

  const ensure = (sessionID: string): Promise<SessionState | null> => {
    if (states.has(sessionID)) return Promise.resolve(states.get(sessionID) ?? null)
    let p = lookups.get(sessionID)
    if (p === undefined) {
      p = doLookup(sessionID).finally(() => lookups.delete(sessionID))
      lookups.set(sessionID, p)
    }
    return p
  }

  // ---- the trigger reducer, driven synchronously ----
  const dispatch = (st: SessionState, event: TriggerEvent): TriggerEffect[] => {
    const wasPaused = st.trigger.paused
    const step = stepTrigger(st.trigger, event, cfg)
    st.trigger = step.state
    if (step.effects.some((e) => e.type === 'runCompact')) {
      // The shared claim: set here, in the same tick as the decision, before any await.
      st.pending = true
      st.ownRequested = true
      st.requestedAt = now()
    }
    if (!wasPaused && st.trigger.paused && st.trigger.pauseReason === 'failures') {
      log('trigger.self-paused', { sessionID: st.id, failures: st.trigger.consecutiveFailures }, 'warn')
    }
    return step.effects
  }

  const notify = async (st: SessionState, text: string): Promise<boolean> => {
    try {
      await ctx.session.synthetic({
        sessionID: st.id,
        text: `${text} (note from the auto-compact plugin; no action needed)`,
        description: text,
        resume: false,
      })
      return true
    } catch (err) {
      log('notify.failed', { sessionID: st.id, text, error: errMsg(err) })
      return false
    }
  }

  const runEffects = async (
    st: SessionState,
    effects: TriggerEffect[],
    delivery: Delivery,
    via: string,
  ): Promise<void> => {
    for (const effect of effects) {
      switch (effect.type) {
        case 'startCheck': {
          const r = await runSafetyCheck(st)
          const more = dispatch(st, { type: 'check.result', gen: effect.gen, outcome: r.outcome, reason: r.reason, nowMs: now() })
          await runEffects(st, more, delivery, via)
          break
        }
        case 'abortCheck':
          st.checkAbort?.abort()
          break
        case 'runCompact':
          await requestCompaction(st, delivery, via)
          break
        case 'logState':
          log('trigger.state', { sessionID: st.id, from: effect.from, to: effect.to, cause: effect.event, tokens: effect.tokens, backoff: effect.backoffTurns })
          break
        case 'logLoopGuard':
          log('trigger.loop-guard', { sessionID: st.id, action: effect.action, tokens: effect.tokens, baseline: effect.baseline, guard: effect.loopGuardTokens })
          break
        case 'toast':
          log('trigger.toast', { sessionID: st.id, text: effect.text })
          await notify(st, effect.text)
          break
        default:
          break // countdown and banner effects: not used here (no countdown, no TUI part)
      }
    }
  }

  const requestCompaction = async (st: SessionState, delivery: Delivery, via: string): Promise<void> => {
    st.compactInFlight = true
    try {
      const item = await ctx.session.compact({ sessionID: st.id, delivery })
      st.ownIds.add(item.id)
      log('compact.requested', { sessionID: st.id, via, delivery, inputID: item.id, tokens: st.trigger.lastTokens })
    } catch (err) {
      st.pending = false
      st.ownRequested = false
      log('compact.request-failed', { sessionID: st.id, via, error: errMsg(err) }, 'warn')
      const more = dispatch(st, { type: 'command.finished', compacted: false, refused: true, detail: errMsg(err) })
      await runEffects(st, more, delivery, via)
    } finally {
      st.compactInFlight = false
    }
  }

  // ---- reading the context size ----
  const readMeasure = async (st: SessionState, via: string): Promise<Measurement | null | 'error'> => {
    try {
      const msgs = messagesOf(await ctx.session.context({ sessionID: st.id }))
      const m = measureContext(msgs, { includeReasoning: oc.includeReasoning })
      if (m === null) {
        log('measure', { sessionID: st.id, via, tokens: null, msgs: msgs.length })
      } else {
        st.lastTokens = m.tokens
        log('measure', {
          sessionID: st.id, via, tokens: m.tokens, measured: m.measured, reasoning: m.reasoning,
          reasoningCounted: oc.includeReasoning, trailing: m.trailing, trailingChars: m.trailingChars, after: m.after, msgs: msgs.length,
        })
      }
      return m
    } catch (err) {
      log('measure.failed', { sessionID: st.id, via, error: errMsg(err) })
      return 'error'
    }
  }

  // ---- hard threshold: the step hook, with session.step.ended as the backup ----
  let stepHookFired = false
  let warnedStepHook = false

  // A compaction we asked for that never reported back (a lost event) must not keep the
  // trigger busy for good: after COMPACT_STUCK_MS it counts as a failed attempt.
  const unstick = async (st: SessionState): Promise<void> => {
    if (st.trigger.phase === 'compacting' && now() - st.requestedAt > COMPACT_STUCK_MS) {
      log('compact.stuck', { sessionID: st.id, ageMs: now() - st.requestedAt }, 'warn')
      st.pending = false
      st.ownRequested = false
      await runEffects(st, dispatch(st, { type: 'command.finished', compacted: false, refused: false, aborted: true, detail: 'no report' }), 'queue', 'unstick')
    }
  }

  const hardCheck = async (st: SessionState, via: 'step' | 'event'): Promise<void> => {
    await unstick(st)
    if (st.pending) {
      log('hard.skip', { sessionID: st.id, via, why: 'pending' })
      return
    }
    const m = await readMeasure(st, via)
    if (m === 'error' || m === null) return // unknown (for instance right after a compaction): do not trigger
    if (st.pending) {
      // The other path claimed while this one was reading.
      log('hard.skip', { sessionID: st.id, via, why: 'pending', tokens: m.tokens })
      return
    }
    if (st.trigger.paused && m.tokens >= cfg.hardThreshold) {
      log('hard.skip', { sessionID: st.id, via, why: 'paused', tokens: m.tokens })
      return
    }
    const loop = st.trigger.loopGuard
    const needsBaseline = loop.armed && loop.baseline === null
    // Step ends are not turn ends: below the hard threshold only the loop guard's first
    // measurement after a compaction goes to the reducer (it becomes the baseline).
    if (m.tokens < cfg.hardThreshold && !needsBaseline) return
    const effects = dispatch(st, { type: 'turn.complete', isMainAgent: true, tokens: m.tokens, nowMs: now() })
    await runEffects(st, effects, 'steer', via)
  }

  const onStepHook = async (e: StepHookEvent): Promise<void> => {
    stepHookFired = true
    try {
      const st = await ensure(e.sessionID)
      if (st === null) return
      st.stepHooks += 1
      await hardCheck(st, 'step')
    } catch (err) {
      log('error', { where: 'step-hook', error: errMsg(err) })
    }
  }

  // ---- soft threshold: the idle hook (a natural break), after the safety check ----
  const onIdleHook = async (e: IdleHookEvent): Promise<void> => {
    try {
      const st = await ensure(e.sessionID)
      if (st === null) return
      await unstick(st)
      const m = await readMeasure(st, 'idle')
      if (m === 'error' || m === null) return
      if (st.pending) {
        log('soft.skip', { sessionID: st.id, why: 'pending', tokens: m.tokens })
        return
      }
      if (st.trigger.paused && m.tokens >= cfg.softThreshold) {
        log('soft.skip', { sessionID: st.id, why: 'paused', tokens: m.tokens })
        return
      }
      const effects = dispatch(st, { type: 'turn.complete', isMainAgent: true, tokens: m.tokens, nowMs: now() })
      await runEffects(st, effects, 'queue', 'idle')
    } catch (err) {
      log('error', { where: 'idle-hook', error: errMsg(err) })
    }
  }

  const runSafetyCheck = async (
    st: SessionState,
  ): Promise<{ outcome: 'safe' | 'not-now' | 'no-answer'; reason: string }> => {
    const ac = new AbortController()
    st.checkAbort = ac
    const started = now()
    let outcome: 'safe' | 'not-now' | 'no-answer'
    let reason: string
    try {
      const msgs = messagesOf(await ctx.session.context({ sessionID: st.id }))
      const tail = tailTranscript(renderSessionMessages(msgs), oc.safetyTailChars, SAFETY_TOOL_RESULT_CAP)
      const prompt =
        'Below is the most recent part of the conversation, oldest first. It uses these line forms: "user: ...", "assistant: ...", "tool_use <tool> (<id>): <json input>", "tool_result (<id>): <output>". Long tool results are shortened, and earlier messages are not shown.\n\n' +
        `<recent-transcript>\n${tail}\n</recent-transcript>\n\n${SAFETY_CHECK_PROMPT_TEMPLATE}`
      log('check.start', { sessionID: st.id, tailChars: tail.length, timeoutMs: oc.safetyTimeoutMs })
      const r = await withTimeout(
        ctx.experimental.generate.text({ prompt, model: st.model }),
        oc.safetyTimeoutMs,
        ac.signal,
      )
      if (r.kind === 'timeout') {
        outcome = 'no-answer'
        reason = 'timeout'
      } else if (r.kind === 'aborted') {
        outcome = 'no-answer'
        reason = 'aborted'
      } else {
        const verdict = parseSafetyVerdict(r.value.text)
        if (verdict.kind === 'safe') {
          outcome = 'safe'
          reason = 'safe'
        } else if (verdict.kind === 'not-now') {
          outcome = 'not-now'
          reason = verdict.reason
        } else {
          outcome = 'no-answer'
          reason = 'unparseable'
        }
      }
    } catch (err) {
      outcome = 'no-answer'
      reason = `error: ${errMsg(err)}`
    } finally {
      if (st.checkAbort === ac) st.checkAbort = null
    }
    log('check.end', { sessionID: st.id, outcome, reason: reason.slice(0, 200), ms: now() - started })
    return { outcome, reason }
  }

  // ---- the handoff, in the compaction hook ----
  let handoffSeq = 0
  const onCompactionHook = async (e: CompactionHookEvent): Promise<void> => {
    const callId = ++handoffSeq
    let st: SessionState | null
    try {
      st = await ensure(e.sessionID)
    } catch {
      st = null
    }
    if (st === null) return // another location, or a child session: OpenCode's own summary runs
    st.compactionModelKey = modelKey(e.model)
    const started = now()
    try {
      const dir = sessionDir(env(), st.id, deps.home)
      const rules = readRules(dir)
      const git = await gitStatus(st.directory)
      const rendered = renderHookMessages(e.messages)
      const transcriptChars = joinTranscript(rendered).length
      const trigger = st.ownRequested ? 'plugin' : 'manual'
      const tokensLabel =
        st.lastTokens !== null ? formatTokens(st.lastTokens) : `~${formatTokens(estimateTokens(transcriptChars))}`
      const nowIso = new Date(now()).toISOString()
      const ask = buildHandoffPrompt(HANDOFF_PROMPT_TEMPLATE, {
        now: nowIso,
        tokens: tokensLabel,
        trigger,
        sessionRules: rules.text,
        git,
        instructionsFile: INSTRUCTIONS_FILE,
      })
      const framing =
        'Below is the full transcript of the session that is about to be compacted, oldest first. It uses these line forms: "user: ...", "assistant: ...", "tool_use <tool> (<id>): <json input>", "tool_result (<id>): <output>".'
      const wrapChars = framing.length + ask.length + 40
      const budgetChars = Math.max(10_000, oc.promptTokenBudget * CHARS_PER_TOKEN - wrapChars)
      const fit = fitTranscript(rendered, budgetChars)
      const transcript = joinTranscript(fit.messages)
      const prompt = `${framing}\n\n<transcript>\n${transcript}\n</transcript>\n\n${ask}`
      log('handoff.start', {
        sessionID: st.id, call: callId, trigger, messages: e.messages.length, model: modelKey(e.model),
        transcriptChars, promptChars: prompt.length, promptTokensEst: estimateTokens(prompt.length),
        trimmedBlocks: fit.trimmedBlocks, trimmedChars: fit.trimmedChars, droppedMessages: fit.droppedMessages,
      })

      const r = await withTimeout(
        ctx.experimental.generate.text({
          prompt,
          model: { id: e.model.id, providerID: e.model.providerID, ...(e.model.variant !== undefined ? { variant: e.model.variant } : {}) },
        }),
        oc.handoffTimeoutMs,
      )
      const ms = now() - started
      if (r.kind !== 'ok') {
        log('handoff.fallback', { sessionID: st.id, call: callId, why: 'timeout', ms }, 'warn')
        return
      }
      const parsed = parseHandoffReply(r.value.text)
      log('handoff.reply', {
        sessionID: st.id, call: callId, ms, replyChars: r.value.text.length, delimiterFound: parsed.delimiterFound,
        part1Chars: parsed.part1.length, part2Chars: parsed.part2?.length ?? 0, part2Usable: parsed.part2Usable,
        valid: parsed.valid, strippedChars: parsed.strippedChars,
      })
      if (!parsed.valid) {
        log('handoff.fallback', { sessionID: st.id, call: callId, why: 'invalid-reply', ms }, 'warn')
        return
      }

      const finalRules = rules.readable && parsed.part2Usable && parsed.part2 !== null ? parsed.part2 : rules.text
      const saved = persistHandoff(dir, parsed.part1, rules.readable && parsed.part2Usable ? parsed.part2 : null)
      log('handoff.files', { sessionID: st.id, call: callId, dir, ...saved })

      let inlineRules: string | null = null
      if (finalRules.trim() !== '') {
        try {
          await ctx.session.instructions.entry.put({
            sessionID: st.id,
            key: RULES_ENTRY_KEY,
            value: `Session rules kept by auto-compact (they carry over compaction):\n\n${finalRules}`,
          })
          log('rules.put', { sessionID: st.id, call: callId, chars: finalRules.length })
        } catch (err) {
          inlineRules = finalRules // fall back to showing them in the summary
          log('rules.put-failed', { sessionID: st.id, call: callId, error: errMsg(err) }, 'warn')
        }
      }
      e.result = {
        summary: buildSummary({ now: nowIso, trigger, tokens: tokensLabel, handoff: parsed.part1, inlineRules }),
      }
      log('handoff.done', { sessionID: st.id, call: callId, ms: now() - started, summaryChars: e.result.summary.length })
    } catch (err) {
      log('handoff.fallback', { sessionID: st.id, call: callId, why: 'error', error: errMsg(err) }, 'warn')
    }
  }

  // ---- other hooks ----
  const onModelRequest = async (e: ModelRequestHookEvent): Promise<void> => {
    try {
      const st = states.has(e.sessionID) ? states.get(e.sessionID)! : await ensure(e.sessionID)
      if (st === null) return
      if (e.kind === 'primary') {
        st.pending = false
        const key = modelKey(e.model)
        if (st.compactionModelKey !== undefined && st.compactionModelKey !== key) {
          // OpenCode bug #70428: a compaction switched the session to the default model.
          log('model.changed-after-compaction', { sessionID: st.id, before: st.compactionModelKey, after: key }, 'warn')
        }
        st.compactionModelKey = undefined
        st.model = e.model
      } else if (e.kind === 'compaction') {
        log('model.request', { sessionID: st.id, kind: e.kind, model: modelKey(e.model) })
      }
    } catch (err) {
      log('error', { where: 'model-request', error: errMsg(err) })
    }
  }

  const onPrompt = async (e: PromptHookEvent): Promise<void> => {
    try {
      const st = states.get(e.sessionID)
      if (st === undefined || st === null) return
      if (st.trigger.phase === 'checking' || st.trigger.phase === 'countdown') {
        await runEffects(st, dispatch(st, { type: 'turn.start', isMainAgent: true }), 'queue', 'prompt')
      }
    } catch (err) {
      log('error', { where: 'prompt-hook', error: errMsg(err) })
    }
  }

  // ---- events ----
  const looksAborted = (error: unknown): boolean => /interrupt|abort|cancel/i.test(JSON.stringify(error ?? ''))

  const handleEvent = async (event: PluginEvent): Promise<void> => {
    const d = event.data ?? {}
    const sessionID: string | undefined = d.sessionID
    if (sessionID === undefined) return
    const st = await ensure(sessionID)
    if (st === null) return // the event stream is service-wide: other folders and child sessions end here
    switch (event.type) {
      case 'session.step.ended':
        if (!stepHookFired && !warnedStepHook && versionAtLeast(ctx.app.version, 2, 6)) {
          warnedStepHook = true
          log('step-hook.never-fired', { sessionID, appVersion: ctx.app.version ?? null,
            note: 'OpenCode 2.6+ should run experimental.step before each step; only the step.ended backup is acting (one step late)' }, 'warn')
        }
        await hardCheck(st, 'event')
        break
      case 'session.compaction.started': {
        st.lastStartedInput = d.inputID
        const own = d.inputID !== undefined ? st.ownIds.has(d.inputID) : st.ownRequested
        log('compaction.started', { sessionID, reason: d.reason ?? null, inputID: d.inputID ?? null, own: own || st.compactInFlight })
        break
      }
      case 'session.compaction.ended': {
        const own = (st.lastStartedInput !== undefined && st.ownIds.has(st.lastStartedInput)) || st.compactInFlight
        st.lastStartedInput = undefined
        st.ownRequested = false
        st.compactions += 1
        log('compaction.ended', { sessionID, own, summaryChars: typeof d.text === 'string' ? d.text.length : null })
        // Any compaction, ours or the user's: cancel pending work, clear counters, arm the loop guard.
        // `pending` stays set until the next primary model request (the hook re-fires in this millisecond).
        await runEffects(st, dispatch(st, { type: 'compact.completed' }), 'queue', 'compaction.ended')
        break
      }
      case 'session.compaction.failed': {
        const own = (d.inputID !== undefined && st.ownIds.has(d.inputID)) || st.compactInFlight
        st.lastStartedInput = undefined
        log('compaction.failed', { sessionID, own, inputID: d.inputID ?? null, error: JSON.stringify(d.error ?? null).slice(0, 300) }, own ? 'warn' : 'info')
        if (own) {
          st.pending = false
          st.ownRequested = false
          const aborted = looksAborted(d.error)
          await runEffects(
            st,
            dispatch(st, { type: 'command.finished', compacted: false, refused: false, aborted, detail: JSON.stringify(d.error ?? null).slice(0, 200) }),
            'queue',
            'compaction.failed',
          )
        }
        break
      }
      default:
        break
    }
  }

  // ---- pause / resume: a server command, state in ctx.storage ----
  const pauseCommand = async (inv: CommandInvocation): Promise<void> => {
    try {
      const st = await ensure(inv.sessionID)
      if (st === null) return
      const words = promptText(inv.prompt).toLowerCase()
      const want = /\b(resume|on)\b/.test(words) ? false : /\b(pause|off)\b/.test(words) ? true : !st.trigger.paused
      if (want !== st.trigger.paused) {
        await runEffects(st, dispatch(st, { type: 'pause.toggle' }), 'queue', 'command')
      }
      try {
        if (st.trigger.paused) await ctx.storage.set(`paused:${st.id}`, true)
        else await ctx.storage.remove(`paused:${st.id}`)
      } catch (err) {
        log('storage.write-failed', { sessionID: st.id, error: errMsg(err) })
      }
      const text = st.trigger.paused
        ? `auto-compact: paused for this session (run /${PAUSE_COMMAND} again to resume)`
        : 'auto-compact: resumed for this session'
      const confirmed = await notify(st, text)
      log('pause', { sessionID: st.id, paused: st.trigger.paused, confirmed })
    } catch (err) {
      log('error', { where: 'pause-command', error: errMsg(err) })
    }
  }

  // ---- wiring ----
  log('load', {
    version: PLUGIN_VERSION, appVersion: ctx.app.version ?? null, directory: ctx.location.directory,
    soft: cfg.softThreshold, hard: cfg.hardThreshold, retryTurns: cfg.retryTurns, retryMinutes: cfg.retryMinutes,
    loopGuard: cfg.loopGuardTokens, includeReasoning: oc.includeReasoning, safetyTailChars: oc.safetyTailChars,
    safetyTimeoutMs: oc.safetyTimeoutMs, handoffTimeoutMs: oc.handoffTimeoutMs, promptTokenBudget: oc.promptTokenBudget,
  })
  if (cfg.hardThreshold <= cfg.softThreshold) {
    log('config.warning', { note: 'hard threshold is at or below the soft threshold: every compaction skips the safety check' }, 'warn')
  }

  const subscription = ctx.event.subscribe({
    types: ['session.step.ended', 'session.compaction.started', 'session.compaction.ended', 'session.compaction.failed'],
    signal: controller.signal,
  })
  void (async () => {
    try {
      for await (const event of subscription) {
        try {
          await handleEvent(event)
        } catch (err) {
          log('error', { where: 'event-handler', type: event.type, error: errMsg(err) })
        }
      }
    } catch (err) {
      if (!controller.signal.aborted) log('error', { where: 'event-loop', error: errMsg(err) })
    }
  })()

  const hook = async (name: string, cb: (input: any) => Promise<void>): Promise<void> => {
    try {
      registrations.push(await ctx.session.hook(name, cb))
    } catch (err) {
      log('hook.register-failed', { name, error: errMsg(err) }, 'warn')
    }
  }
  await hook('experimental.step', onStepHook) // registers silently and never fires on 2.5.1
  await hook('experimental.idle', onIdleHook)
  await hook('compaction', onCompactionHook)
  await hook('model.request', onModelRequest)
  await hook('prompt', onPrompt)
  try {
    registrations.push(
      await ctx.command.transform((editor) => {
        editor.add({
          name: PAUSE_COMMAND,
          description: 'Pause or resume auto-compact for this session (add "pause" or "resume" to be explicit).',
          execute: pauseCommand,
        })
      }),
    )
  } catch (err) {
    log('hook.register-failed', { name: 'command', error: errMsg(err) }, 'warn')
  }

  return {
    config: cfg,
    options: oc,
    state: (sessionID) => states.get(sessionID),
    cleanup: async () => {
      controller.abort()
      for (const st of states.values()) st?.checkAbort?.abort()
      for (const r of registrations) {
        try {
          await r.dispose()
        } catch {
          // best effort
        }
      }
    },
  }
}

export async function setup(ctx: PluginContext, deps: Deps = {}): Promise<() => Promise<void>> {
  const handle = await createPlugin(ctx, deps)
  return handle.cleanup
}
