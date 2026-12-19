// OpenCode server-plugin adapter for auto-compact.
//
// Watches each session's context size and compacts at two thresholds, writing a handoff in
// place of OpenCode's own summary. The decisions (backoff, loop guard, self-pause) come from
// core/trigger.ts; the handoff prompt, reply parsing and file rotation from core/handoff.ts.
// This file is the glue to OpenCode's plugin API. See opencode/README.md for the design notes
// and the OpenCode versions it was measured on (2.5.1 and 2.6.4).

import { execFile } from 'node:child_process'
import { realpathSync } from 'node:fs'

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
import type { RulesPlacement } from './reply'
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
// event cannot keep the trigger busy forever. (Never shorter than the handoff time limit.)
const COMPACT_STUCK_MS = 10 * 60_000
// After a compaction the `pending` flag waits for the next primary model request. If the session
// is idle and none comes within this time, the flag is dropped so the checks can run again.
const PENDING_STUCK_MS = 2 * 60_000
// Calls into OpenCode that are expected to be instant (a session lookup, putting the rules).
const HOST_CALL_TIMEOUT_MS = 10_000
const GIT_TIMEOUT_MS = 5_000
const SAFETY_TOOL_RESULT_CAP = 1_500
// The first wait before listening to the event stream again after it ended, and the longest.
const RESUBSCRIBE_MS = 500
const RESUBSCRIBE_MAX_MS = 30_000
// Events every supported OpenCode sends, and later ones (2.6.4) that a host may not know.
const BASE_EVENT_TYPES = ['session.step.ended', 'session.compaction.started', 'session.compaction.ended', 'session.compaction.failed']
// Consecutive subscriptions that throw before any event, before the later types are given up on.
const PRE_EVENT_THROWS_BEFORE_FALLBACK = 3
const EXTRA_EVENT_TYPES = ['session.execution.interrupted', 'session.moved', 'session.deleted']

export interface Deps {
  now?: () => number
  env?: () => Env
  home?: string
  git?: (cwd: string) => Promise<string>
  warn?: (line: string) => void
  // The first wait before the event stream is listened to again after it ends (tests use a tiny one).
  resubscribeMs?: number
  // The time limit for calls into OpenCode that should be instant (tests use a short one).
  hostCallTimeoutMs?: number
}

// One running handoff (a compaction hook call). `cancelled` is set when the compaction it
// belongs to was cancelled or failed, or the session went away: nothing may be written then.
interface HandoffRun {
  cancelled: boolean
}

export interface SessionState {
  id: string
  directory: string
  trigger: TriggerState
  // ONE flag shared by the step hook and the step.ended event. Set synchronously when either
  // decides to compact (and when any compaction ends, for the hook re-fire that follows);
  // cleared by the next primary model.request, by a failed or aborted compaction, or after
  // PENDING_STUCK_MS with the session idle. NOT cleared by compaction.ended alone (it races the
  // hook re-fire).
  pending: boolean
  pendingSince: number
  // We asked for a compaction and it has not ended or failed yet (labels the handoff).
  ownRequested: boolean
  compactInFlight: boolean
  requestedAt: number
  // Any compaction, ours or not, has started and not yet ended or failed: the checks stand by.
  compactionRunning: boolean
  compactionStartedAt: number
  // Why the running compaction started ('auto' is OpenCode's own trigger), when it announced it.
  lastReason: string | undefined
  // Primary model requests seen in this session, and the count when the running compaction
  // started: a compaction.ended that arrives after a primary request has already happened must
  // not raise `pending` again (the request cleared it).
  primarySeq: number
  compactionPrimarySeq: number | undefined
  ownIds: Set<string>
  lastStartedInput: string | undefined
  checkAbort: AbortController | null
  handoff: HandoffRun | null
  // The rules entry exists in this session's instructions (we put it in this run).
  rulesEntry: boolean
  // The session left the plugin's folder or was deleted: nothing more is done for it.
  gone: boolean
  model: ModelRef | undefined
  compactionModelKey: string | undefined
  lastTokens: number | null
  stepHooks: number
  stepEndsWithoutHook: number
  compactions: number
}

type Delivery = 'steer' | 'queue'

const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err))
const formatTokens = (n: number): string => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
const modelKey = (m: ModelRef | undefined): string =>
  m === undefined ? 'unknown' : `${m.providerID}/${m.id}${m.variant !== undefined ? `:${m.variant}` : ''}`
const stripSlash = (p: string): string => p.replace(/\/+$/, '')
// A path as the filesystem sees it (symlinks followed), so /tmp and /private/tmp compare equal.
const canonical = (p: string): string => {
  try {
    return stripSlash(realpathSync(p))
  } catch {
    return stripSlash(p)
  }
}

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
  const pluginDirectory = canonical(ctx.location.directory)
  // A compaction that reports nothing for this long is given up on (see COMPACT_STUCK_MS).
  const hostMs = deps.hostCallTimeoutMs ?? HOST_CALL_TIMEOUT_MS
  const stuckMs = Math.max(COMPACT_STUCK_MS, oc.handoffTimeoutMs + 2 * 60_000)

  // ---- logging ----
  const log = (ev: string, fields: Record<string, unknown> = {}, level: 'info' | 'warn' = 'info'): void => {
    const line = JSON.stringify({ ts: new Date(now()).toISOString(), ev, ...fields })
    if (oc.log) appendLog(env(), line, deps.home)
    if (level === 'warn') warnOut(`[auto-compact] ${line}`)
  }

  // ---- per-session state, with one scope lookup per session ----
  const states = new Map<string, SessionState | null>()
  const lookups = new Map<string, Promise<SessionState | null>>()
  // Bumped by every prompt: an idle check that started before a prompt must not go on after it.
  const promptSeqs = new Map<string, number>()
  const promptSeq = (sessionID: string): number => promptSeqs.get(sessionID) ?? 0
  // Bumped when a session is forgotten (moved, deleted): a lookup that started before cannot cache.
  const lookupGens = new Map<string, number>()
  const lookupGen = (sessionID: string): number => lookupGens.get(sessionID) ?? 0

  const doLookup = async (sessionID: string): Promise<SessionState | null> => {
    const gen = lookupGen(sessionID)
    let info
    try {
      info = await ctx.session.get({ sessionID })
    } catch (err) {
      // Not cached: the next call tries again.
      log('scope.lookup-failed', { sessionID, error: errMsg(err) })
      return null
    }
    if (lookupGen(sessionID) !== gen) {
      // The session was moved or deleted while this was being looked up: the answer is stale.
      log('scope.lookup-stale', { sessionID })
      return null
    }
    const directory = info.location?.directory
    if (info.parentID !== undefined && info.parentID !== null) {
      states.set(sessionID, null)
      log('scope.skip', { sessionID, why: 'child-session', parentID: info.parentID })
      return null
    }
    if (directory === undefined || canonical(directory) !== pluginDirectory) {
      states.set(sessionID, null)
      log('scope.skip', { sessionID, why: 'other-location', directory: directory ?? null })
      return null
    }
    // Two workspaces can share one absolute path: when both sides name a workspace, it must match.
    const workspace = info.location?.workspaceID
    if (workspace !== undefined && ctx.location.workspaceID !== undefined && workspace !== ctx.location.workspaceID) {
      states.set(sessionID, null)
      log('scope.skip', { sessionID, why: 'other-workspace', workspaceID: workspace })
      return null
    }
    const st: SessionState = {
      id: sessionID,
      directory,
      trigger: createInitialState(),
      pending: false,
      pendingSince: 0,
      ownRequested: false,
      compactInFlight: false,
      requestedAt: 0,
      compactionRunning: false,
      compactionStartedAt: 0,
      lastReason: undefined,
      primarySeq: 0,
      compactionPrimarySeq: undefined,
      ownIds: new Set(),
      lastStartedInput: undefined,
      checkAbort: null,
      handoff: null,
      rulesEntry: false,
      gone: false,
      model: info.model,
      compactionModelKey: undefined,
      lastTokens: null,
      stepHooks: 0,
      stepEndsWithoutHook: 0,
      compactions: 0,
    }
    try {
      if ((await ctx.storage.get(`paused:${sessionID}`)) === true) {
        st.trigger = { ...st.trigger, paused: true, pauseReason: 'user' }
      }
    } catch (err) {
      log('storage.read-failed', { sessionID, error: errMsg(err) })
    }
    if (lookupGen(sessionID) !== gen) {
      log('scope.lookup-stale', { sessionID })
      return null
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

  // A session was deleted, or moved to another folder (it may have moved INTO this one, so the
  // answer cached for it is dropped and the next event looks it up again). Anything still in
  // flight for it stops acting.
  const forget = async (sessionID: string, why: 'deleted' | 'moved'): Promise<void> => {
    const st = states.get(sessionID)
    states.delete(sessionID)
    lookups.delete(sessionID)
    promptSeqs.delete(sessionID)
    lookupGens.set(sessionID, lookupGen(sessionID) + 1)
    log('scope.forget', { sessionID, why, wasInScope: st !== undefined && st !== null })
    if (st === undefined || st === null) return
    st.gone = true
    st.checkAbort?.abort()
    if (st.handoff !== null) st.handoff.cancelled = true
    if (why === 'deleted') {
      try {
        await ctx.storage.remove(`paused:${sessionID}`)
      } catch (err) {
        log('storage.write-failed', { sessionID, error: errMsg(err) })
      }
    }
  }

  // ---- the trigger reducer, driven synchronously ----
  const dispatch = (st: SessionState, event: TriggerEvent): TriggerEffect[] => {
    const wasPaused = st.trigger.paused
    const step = stepTrigger(st.trigger, event, cfg)
    st.trigger = step.state
    if (step.effects.some((e) => e.type === 'runCompact')) {
      // The shared claim: set here, in the same tick as the decision, before any await.
      st.pending = true
      st.pendingSince = now()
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

  const isLogEffect = (e: TriggerEffect): boolean => e.type === 'logState' || e.type === 'logLoopGuard'

  const runEffects = async (
    st: SessionState,
    effects: TriggerEffect[],
    delivery: Delivery,
    via: string,
  ): Promise<void> => {
    // The log lines come first, so the log reads in the order things happened (the reducer
    // lists them after the actions they describe, which take time to finish).
    const ordered = [...effects.filter(isLogEffect), ...effects.filter((e) => !isLogEffect(e))]
    for (const effect of ordered) {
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
      if (item?.id !== undefined) st.ownIds.add(item.id)
      log('compact.requested', { sessionID: st.id, via, delivery, inputID: item?.id ?? null, tokens: st.trigger.lastTokens })
      if (item?.delivery !== undefined && item.delivery !== delivery) {
        // A compaction was already waiting, so ours merged into it and keeps its delivery mode.
        log('compact.merged', { sessionID: st.id, via, requested: delivery, existing: item.delivery, inputID: item.id }, 'warn')
      }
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

  // Lost events must not keep the trigger busy for good:
  //  - a compaction we asked for that never reported back counts as a FAILED attempt after
  //    stuckMs (three in a row self-pause the session, as on Claude Code);
  //  - a compaction seen starting that never ended stops holding the checks back;
  //  - with the session idle, the `pending` flag (waiting for a primary model request) is
  //    dropped after PENDING_STUCK_MS.
  const unstick = async (st: SessionState): Promise<void> => {
    if (st.compactionRunning && now() - st.compactionStartedAt > stuckMs) {
      log('compaction.stuck', { sessionID: st.id, ageMs: now() - st.compactionStartedAt }, 'warn')
      st.compactionRunning = false
    }
    if (st.trigger.phase === 'compacting' && now() - st.requestedAt > stuckMs) {
      log('compact.stuck', { sessionID: st.id, ageMs: now() - st.requestedAt }, 'warn')
      st.pending = false
      st.ownRequested = false
      st.compactionRunning = false
      // The abandoned compaction is forgotten, so a late event for it cannot be pinned on a retry.
      st.ownIds.clear()
      st.lastStartedInput = undefined
      st.lastReason = undefined
      st.compactionPrimarySeq = undefined
      await runEffects(st, dispatch(st, { type: 'command.finished', compacted: false, refused: false, aborted: false, detail: 'no report' }), 'queue', 'unstick')
    } else if (st.pending && st.trigger.phase === 'idle' && !st.compactionRunning && now() - st.pendingSince > PENDING_STUCK_MS) {
      log('pending.expired', { sessionID: st.id, ageMs: now() - st.pendingSince, note: 'no primary model request followed the last compaction' }, 'warn')
      st.pending = false
      st.ownRequested = false
    }
  }

  const hardCheck = async (st: SessionState, via: 'step' | 'event'): Promise<void> => {
    if (st.gone) return
    await unstick(st)
    if (st.compactionRunning) {
      log('hard.skip', { sessionID: st.id, via, why: 'compaction-running' })
      return
    }
    if (st.pending) {
      log('hard.skip', { sessionID: st.id, via, why: 'pending' })
      return
    }
    const m = await readMeasure(st, via)
    if (m === 'error' || m === null) return // unknown (for instance right after a compaction): do not trigger
    if (st.pending || st.compactionRunning || st.gone) {
      // The other path claimed (or a compaction started) while this one was reading.
      log('hard.skip', { sessionID: st.id, via, why: st.compactionRunning ? 'compaction-running' : 'pending', tokens: m.tokens })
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
    // The baseline is the prompt size WITHOUT the tool output that came after it: a huge
    // result in the first step after a compaction must not lift the baseline past the point
    // where the guard would hold back a compaction that step needs.
    const tokens = needsBaseline ? m.measured : m.tokens
    const effects = dispatch(st, { type: 'turn.complete', isMainAgent: true, tokens, nowMs: now() })
    await runEffects(st, effects, 'steer', via)
  }

  const onStepHook = async (e: StepHookEvent): Promise<void> => {
    stepHookFired = true
    try {
      const st = await ensure(e.sessionID)
      if (st === null) return
      st.stepHooks += 1
      st.stepEndsWithoutHook = 0
      await hardCheck(st, 'step')
    } catch (err) {
      log('error', { where: 'step-hook', error: errMsg(err) })
    }
  }

  // ---- soft threshold: the idle hook (a natural break), after the safety check ----
  const onIdleHook = async (e: IdleHookEvent): Promise<void> => {
    const seq = promptSeq(e.sessionID) // before any await: a prompt after this point cancels us
    try {
      const st = await ensure(e.sessionID)
      if (st === null || st.gone) return
      if ((e.background?.length ?? 0) > 0) {
        // Work the session started (a shell, a subagent) is still running; the hook runs again
        // when it finishes, and OpenCode's own idle compaction waits for it too.
        log('soft.skip', { sessionID: st.id, why: 'background', jobs: e.background.length })
        return
      }
      await unstick(st)
      if (st.compactionRunning) {
        log('soft.skip', { sessionID: st.id, why: 'compaction-running' })
        return
      }
      if (st.pending) {
        log('soft.skip', { sessionID: st.id, why: 'pending' })
        return
      }
      const m = await readMeasure(st, 'idle')
      if (m === 'error' || m === null) return
      if (st.pending || st.compactionRunning) {
        log('soft.skip', { sessionID: st.id, why: st.compactionRunning ? 'compaction-running' : 'pending', tokens: m.tokens })
        return
      }
      if (st.trigger.paused && m.tokens >= cfg.softThreshold) {
        log('soft.skip', { sessionID: st.id, why: 'paused', tokens: m.tokens })
        return
      }
      if (promptSeq(st.id) !== seq || st.gone) {
        log('soft.skip', { sessionID: st.id, why: 'prompt-arrived', tokens: m.tokens })
        return
      }
      // As on the hard path: the loop guard's baseline is the prompt size without trailing tool output.
      const needsBaseline = st.trigger.loopGuard.armed && st.trigger.loopGuard.baseline === null
      const effects = dispatch(st, { type: 'turn.complete', isMainAgent: true, tokens: needsBaseline ? m.measured : m.tokens, nowMs: now() })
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

  // Takes the session rules out of the instructions when there are none to carry (best effort).
  const clearRulesEntry = async (st: SessionState, callId: number): Promise<void> => {
    const remove = ctx.session.instructions.entry.remove
    if (typeof remove !== 'function') {
      log('rules.remove-unsupported', { sessionID: st.id, call: callId })
      return
    }
    try {
      const r = await withTimeout(remove({ sessionID: st.id, key: RULES_ENTRY_KEY }), hostMs)
      if (r.kind !== 'ok') throw new Error('timed out')
      st.rulesEntry = false
      log('rules.removed', { sessionID: st.id, call: callId })
    } catch (err) {
      log('rules.remove-failed', { sessionID: st.id, call: callId, error: errMsg(err) })
    }
  }

  const onCompactionHook = async (e: CompactionHookEvent): Promise<void> => {
    const callId = ++handoffSeq
    let st: SessionState | null = null
    try {
      const looked = await withTimeout(ensure(e.sessionID), hostMs)
      st = looked.kind === 'ok' ? looked.value : null
      if (looked.kind === 'timeout') log('scope.lookup-failed', { sessionID: e.sessionID, error: 'timed out' })
    } catch {
      st = null
    }
    if (st === null || st.gone) return // another location, or a child session: OpenCode's own summary runs
    const session = st
    if (session.handoff !== null && !session.handoff.cancelled) {
      // One handoff per session at a time: two would race on the file rotation and the rules entry.
      log('handoff.fallback', { sessionID: session.id, call: callId, why: 'handoff-already-running' }, 'warn')
      return
    }
    const run: HandoffRun = { cancelled: false }
    session.handoff = run
    const dead = (): boolean => run.cancelled || session.gone || controller.signal.aborted
    // The model name the SESSION uses, not the compaction hook's (which is the compaction
    // agent's, when one is configured): the point is to catch a session switched to another model.
    session.compactionModelKey = session.model !== undefined ? modelKey(session.model) : undefined
    const started = now()
    try {
      const dir = sessionDir(env(), session.id, deps.home)
      const rules = readRules(dir)
      const git = await gitStatus(session.directory)
      if (dead()) {
        log('handoff.discarded', { sessionID: session.id, call: callId, why: 'compaction-cancelled', ms: now() - started })
        return
      }
      const rendered = renderHookMessages(e.messages)
      const transcriptChars = joinTranscript(rendered).length
      const trigger = session.ownRequested ? 'plugin' : session.lastReason === 'auto' ? 'auto' : 'manual'
      const tokensLabel =
        session.lastTokens !== null ? formatTokens(session.lastTokens) : `~${formatTokens(estimateTokens(transcriptChars))}`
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
        sessionID: session.id, call: callId, trigger, messages: e.messages.length, model: modelKey(e.model),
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
        log('handoff.fallback', { sessionID: session.id, call: callId, why: 'timeout', ms }, 'warn')
        return
      }
      if (dead()) {
        // The compaction was cancelled (Esc) or failed while the model wrote: nothing is
        // rotated, written or put for a compaction that did not happen.
        log('handoff.discarded', { sessionID: session.id, call: callId, why: 'compaction-cancelled', ms })
        return
      }
      const parsed = parseHandoffReply(r.value.text)
      log('handoff.reply', {
        sessionID: session.id, call: callId, ms, replyChars: r.value.text.length, delimiterFound: parsed.delimiterFound,
        part1Chars: parsed.part1.length, part2Chars: parsed.part2?.length ?? 0, part2Usable: parsed.part2Usable,
        valid: parsed.valid, strippedChars: parsed.strippedChars,
      })
      if (!parsed.valid) {
        log('handoff.fallback', { sessionID: session.id, call: callId, why: 'invalid-reply', ms }, 'warn')
        return
      }

      // New rules from the reply are used only when the old rules file could be read (an unreadable
      // file might hold rules the reply did not see, and writing over it would lose them).
      const newRules = rules.readable && parsed.part2Usable && parsed.part2 !== null ? parsed.part2 : null
      const finalRules = newRules ?? rules.text
      const saved = persistHandoff(dir, parsed.part1, newRules)
      log('handoff.files', { sessionID: session.id, call: callId, dir, ...saved })

      let placement: RulesPlacement = { kind: 'none' }
      if (finalRules.trim() !== '') {
        try {
          const put = await withTimeout(
            ctx.session.instructions.entry.put({
              sessionID: session.id,
              key: RULES_ENTRY_KEY,
              value: `Session rules kept by auto-compact (they carry over compaction):\n\n${finalRules}`,
            }),
            hostMs,
          )
          if (put.kind !== 'ok') throw new Error('timed out')
          placement = { kind: 'instructions' }
          session.rulesEntry = true
          log('rules.put', { sessionID: session.id, call: callId, chars: finalRules.length })
        } catch (err) {
          placement = { kind: 'inline', text: finalRules } // fall back to showing them in the summary
          log('rules.put-failed', { sessionID: session.id, call: callId, error: errMsg(err) }, 'warn')
        }
      } else if (rules.readable && session.rulesEntry) {
        await clearRulesEntry(session, callId) // none to carry now: do not leave an old block behind
      }
      if (dead()) {
        // Cancelled while the rules were being put: no result for a compaction that did not happen.
        log('handoff.discarded', { sessionID: session.id, call: callId, why: 'compaction-cancelled', ms: now() - started })
        return
      }
      e.result = {
        summary: buildSummary({ now: nowIso, trigger, tokens: tokensLabel, handoff: parsed.part1, rules: placement }),
      }
      log('handoff.done', { sessionID: session.id, call: callId, ms: now() - started, summaryChars: e.result.summary.length, rules: placement.kind })
    } catch (err) {
      log('handoff.fallback', { sessionID: session.id, call: callId, why: 'error', error: errMsg(err) }, 'warn')
    } finally {
      if (session.handoff === run) session.handoff = null
    }
  }

  // ---- other hooks ----
  const onModelRequest = async (e: ModelRequestHookEvent): Promise<void> => {
    try {
      const st = states.has(e.sessionID) ? states.get(e.sessionID)! : await ensure(e.sessionID)
      if (st === null) return
      if (e.kind === 'primary') {
        st.pending = false
        st.primarySeq += 1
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

  // A turn ending is not a reason to keep waiting: a new prompt cancels a running check.
  const cancelCheck = async (st: SessionState, via: string): Promise<void> => {
    if (st.trigger.phase === 'checking' || st.trigger.phase === 'countdown') {
      await runEffects(st, dispatch(st, { type: 'turn.start', isMainAgent: true }), 'queue', via)
    }
  }

  const onPrompt = async (e: PromptHookEvent): Promise<void> => {
    try {
      const known = states.get(e.sessionID)
      if (known === null) return // out of scope
      promptSeqs.set(e.sessionID, promptSeq(e.sessionID) + 1) // before any await
      if (known === undefined) return
      await cancelCheck(known, 'prompt')
      // A new prompt starts a new turn: a hold-over `pending` from the last compaction (the one
      // that waits for the next primary model request) has done its job.
      if (known.pending && known.trigger.phase === 'idle' && !known.compactionRunning) {
        known.pending = false
        known.ownRequested = false
      }
    } catch (err) {
      log('error', { where: 'prompt-hook', error: errMsg(err) })
    }
  }

  // ---- events ----
  const looksAborted = (error: unknown): boolean => /interrupt|abort|cancel/i.test(JSON.stringify(error ?? ''))

  // The one rule for "is this compaction ours?", for started, ended and failed alike: by the id
  // when the event has one, else by whether we have a request outstanding.
  const isOwn = (st: SessionState, inputID: string | undefined): boolean =>
    inputID !== undefined ? st.ownIds.has(inputID) : st.ownRequested || st.compactInFlight

  const handleEvent = async (event: PluginEvent): Promise<void> => {
    const d = event.data ?? {}
    const sessionID: string | undefined = d.sessionID
    if (sessionID === undefined) return
    // These two matter even for a session cached as out of scope (it may be moving in).
    if (event.type === 'session.deleted') return forget(sessionID, 'deleted')
    if (event.type === 'session.moved') return forget(sessionID, 'moved')
    const st = await ensure(sessionID)
    if (st === null) return // the event stream is service-wide: other folders and child sessions end here
    switch (event.type) {
      case 'session.step.ended':
        if (!stepHookFired) st.stepEndsWithoutHook += 1
        if (!stepHookFired && st.stepEndsWithoutHook >= 2 && !warnedStepHook && versionAtLeast(ctx.app.version, 2, 6)) {
          // Two step ends with no step hook in between (one can come just after a reload).
          warnedStepHook = true
          log('step-hook.never-fired', { sessionID, appVersion: ctx.app.version ?? null,
            note: 'OpenCode 2.6+ should run experimental.step before each step; only the step.ended backup is acting (one step late)' }, 'warn')
        }
        await hardCheck(st, 'event')
        break
      case 'session.compaction.started': {
        st.lastStartedInput = d.inputID
        st.lastReason = d.reason
        // Any compaction, ours or not, holds the checks back until it ends or fails.
        st.compactionRunning = true
        st.compactionStartedAt = now()
        st.compactionPrimarySeq = st.primarySeq
        const own = isOwn(st, d.inputID)
        log('compaction.started', { sessionID, reason: d.reason ?? null, inputID: d.inputID ?? null, own })
        if (d.reason === 'auto') {
          log('compaction.auto-seen', {
            sessionID,
            note: 'OpenCode started its own automatic compaction: set "compaction": { "auto": false } so this plugin decides when to compact',
          }, 'warn')
        }
        break
      }
      case 'session.compaction.ended': {
        const own = isOwn(st, st.lastStartedInput)
        if (st.lastStartedInput !== undefined) st.ownIds.delete(st.lastStartedInput)
        st.lastStartedInput = undefined
        st.lastReason = undefined
        st.ownRequested = false
        st.compactionRunning = false
        st.compactions += 1
        log('compaction.ended', { sessionID, own, summaryChars: typeof d.text === 'string' ? d.text.length : null })
        // The step hook re-fires in this same millisecond, and the context it reads may still be
        // the old one: keep (or raise) the flag until the next primary model request.
        // But not when a primary request already ran since this compaction started: it cleared the
        // flag, and the event only arrived late.
        if (st.compactionPrimarySeq === undefined || st.compactionPrimarySeq === st.primarySeq) {
          st.pending = true
          st.pendingSince = now()
        }
        st.compactionPrimarySeq = undefined
        // Any compaction, ours or the user's: cancel pending work, clear counters, arm the loop guard.
        await runEffects(st, dispatch(st, { type: 'compact.completed' }), 'queue', 'compaction.ended')
        break
      }
      case 'session.compaction.failed': {
        const own = isOwn(st, d.inputID)
        if (d.inputID !== undefined) st.ownIds.delete(d.inputID)
        st.lastStartedInput = undefined
        st.lastReason = undefined
        st.compactionPrimarySeq = undefined
        st.compactionRunning = false
        // A handoff still being written for this compaction is moot (Esc, or the model failed).
        if (st.handoff !== null) st.handoff.cancelled = true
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
      case 'session.execution.interrupted':
        // A safety check in progress stops, whatever the reason. A handoff still being written is
        // discarded only for a user or shutdown interrupt: Esc on a compaction also arrives as
        // compaction.failed, and a "superseded" or "inactivity" interrupt must not throw away a good one.
        if (st.handoff !== null && (d.reason === 'user' || d.reason === 'shutdown')) st.handoff.cancelled = true
        await cancelCheck(st, 'interrupt')
        break
      default:
        break
    }
  }

  // ---- pause / resume: a server command, state in ctx.storage ----
  const pauseCommand = async (inv: CommandInvocation): Promise<void> => {
    try {
      const st = await ensure(inv.sessionID)
      if (st === null) return
      // The first word decides: "resume"/"on" or "pause"/"off"; anything else toggles.
      const word = promptText(inv.prompt).trim().toLowerCase().split(/\s+/)[0] ?? ''
      const want = word === 'resume' || word === 'on' ? false : word === 'pause' || word === 'off' ? true : !st.trigger.paused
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

  // The event stream, kept alive: if it ends or throws while the plugin is running, listen again
  // after a short wait (the wait doubles up to RESUBSCRIBE_MAX_MS and resets when events arrive).
  // A host that does not know the later event types gets the base list instead.
  const pause = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer)
        controller.signal.removeEventListener('abort', done)
        resolve()
      }
      const timer = setTimeout(done, ms)
      controller.signal.addEventListener('abort', done)
    })
  const listen = async (): Promise<void> => {
    const firstWait = deps.resubscribeMs ?? RESUBSCRIBE_MS
    let wait = firstWait
    const fullTypes: readonly string[] = [...BASE_EVENT_TYPES, ...EXTRA_EVENT_TYPES]
    let types = fullTypes
    let preEventThrows = 0 // consecutive subscriptions that threw before delivering anything
    while (!controller.signal.aborted) {
      let received = false
      let threw = false
      try {
        const subscription = ctx.event.subscribe({ types, signal: controller.signal })
        for await (const event of subscription) {
          received = true
          wait = firstWait
          try {
            await handleEvent(event)
          } catch (err) {
            log('error', { where: 'event-handler', type: event.type, error: errMsg(err) })
          }
        }
        if (!controller.signal.aborted) log('event-stream.end', { note: 'the event stream ended; listening again' }, 'warn')
      } catch (err) {
        threw = true
        if (!controller.signal.aborted) log('event-stream.error', { error: errMsg(err), note: 'listening again' }, 'warn')
      }
      if (controller.signal.aborted) return
      // Several subscriptions in a row that threw before delivering anything suggest a host that
      // rejects the later event types (2.6.4 ignores unknown ones and subscribes to the rest); one
      // hiccup, or a stream that simply ended, keeps the full list. The fallback is never permanent:
      // after a connection that worked, the full list is tried again.
      if (threw && !received) {
        preEventThrows += 1
        if (preEventThrows >= PRE_EVENT_THROWS_BEFORE_FALLBACK && types === fullTypes) {
          types = BASE_EVENT_TYPES
          log('event-stream.fallback', { throws: preEventThrows, note: 'retrying without the interrupt, moved and deleted events' }, 'warn')
        }
      } else {
        preEventThrows = 0
        if (types !== fullTypes) {
          types = fullTypes
          log('event-stream.retry-full', { note: 'a connection worked; trying the full event list again' })
        }
      }
      await pause(wait)
      wait = Math.min(wait * 2, RESUBSCRIBE_MAX_MS)
    }
  }
  void listen()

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
      for (const st of states.values()) {
        st?.checkAbort?.abort()
        if (st?.handoff != null) st.handoff.cancelled = true
      }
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
