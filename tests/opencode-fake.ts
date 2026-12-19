// A fake OpenCode plugin context for the adapter tests (opencode/plugin.ts).
//
// It records every call the adapter makes (compact, generate.text, instructions.entry.put,
// synthetic), keeps per-session messages and session info that a test can change, and lets a
// test fire hooks and push events. Time is real unless a test moves `clock`; generate.text
// answers through a function the test sets.
//
// The event order follows what the live runs showed: the idle hook is followed about 1 ms later
// by the session's step.ended event; a compaction announces itself with compaction.started, the
// hook runs, compaction.ended follows and the step hook re-fires in the same millisecond.

import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createPlugin } from '../opencode/plugin'
import type { Deps, PluginHandle } from '../opencode/plugin'
import type { PluginContext, PluginEvent, SessionInfo, SessionMsg, TokenUsage } from '../opencode/types'

export const DIR = '/work/project'
export const MODEL = { id: 'qwen4', providerID: 'omlx' }

export const usage = (input: number, output = 100, reasoning = 0, read = 0, write = 0): TokenUsage => ({
  input,
  output,
  reasoning,
  cache: { read, write },
})

export const assistantMsg = (
  tokens: TokenUsage | undefined,
  content: SessionMsg['content'] = [{ type: 'text', text: 'ok' }],
): SessionMsg => ({ type: 'assistant', ...(tokens === undefined ? {} : { tokens }), content })

export const toolPart = (id: string, name: string, result: string, input: unknown = {}) => ({
  type: 'tool',
  id,
  name,
  state: { status: 'completed', input, content: [{ type: 'text', text: result }] },
})

export const userMsg = (text: string): SessionMsg => ({ type: 'user', text })
export const compactionMsg = (): SessionMsg => ({ type: 'compaction', status: 'completed', summary: 'sum' })

// A reply that passes the handoff checks.
export const GOOD_REPLY = [
  '# Handoff — main session — 2026-12-19T00:00:00Z — ~100k — plugin — handoff mode normal',
  '',
  '## Task State',
  'Working on the adapter. '.repeat(20),
  '',
  '## Next',
  '- continue the work',
  '',
  '=====SESSION-RULES.md=====',
  '## Session rules',
  '- keep it short (2026-12-19)',
].join('\n')

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

export const settle = async (rounds = 6): Promise<void> => {
  for (let i = 0; i < rounds; i++) await sleep(0)
}

export interface Fake {
  ctx: PluginContext
  stateRoot: string
  env: Record<string, string | undefined>
  deps: Deps
  hooks: Map<string, (e: any) => Promise<void> | void>
  // A clock the plugin reads (deps.now). Tests move it with `advance`.
  clock: { t: number }
  advance: (ms: number) => void
  commands: Map<string, (inv: any) => Promise<void>>
  calls: {
    compact: Array<{ sessionID: string; delivery?: string }>
    generate: Array<{ prompt: string; model?: unknown }>
    put: Array<{ sessionID: string; key: string; value: string }>
    remove: Array<{ sessionID: string; key: string }>
    subscribe: Array<readonly string[]>
    synthetic: Array<{ sessionID: string; text: string; description?: string; resume?: boolean }>
    get: string[]
    storage: Map<string, unknown>
  }
  sessions: Map<string, SessionInfo>
  messages: Map<string, SessionMsg[]>
  generateReply: (prompt: string) => Promise<string>
  compactImpl: (input: { sessionID: string; delivery?: string }) => Promise<{ id: string; delivery?: string }>
  putImpl: (input: any) => Promise<unknown>
  removeImpl: (input: any) => Promise<unknown>
  // Awaited inside ctx.session.context(), so a test can hold a read open.
  contextGate: (() => Promise<void>) | null
  // Makes subscribe() throw for these event types (a host that does not know them).
  rejectEventType: ((type: string) => boolean) | null
  endStream: () => void
  failStream: (err: Error) => void
  lastInputID: () => string | undefined
  push: (event: PluginEvent) => void
  start: () => Promise<PluginHandle>
  stop: () => Promise<void>
  log: () => Array<Record<string, any>>
  logOf: (ev: string) => Array<Record<string, any>>
  warnings: string[]
  addSession: (id: string, extra?: Partial<SessionInfo>) => void
  fireStep: (sessionID: string, first?: boolean) => Promise<void>
  fireIdle: (sessionID: string, opts?: { background?: unknown[]; replayStepEnded?: boolean }) => Promise<void>
  fireModelRequest: (sessionID: string, kind?: string, model?: any) => Promise<void>
  stepEnded: (sessionID: string) => Promise<void>
  runCompaction: (sessionID: string, messages?: any[]) => Promise<{ result?: { summary: string }; event: any }>
  // The whole live order: compaction.started, the hook, compaction.ended, then the step hook
  // re-fires with `refireMessages` as the context (the old context when the read is stale).
  replayCompaction: (
    sessionID: string,
    opts?: { reason?: string; inputID?: string; refireMessages?: SessionMsg[]; hookMessages?: any[] },
  ) => Promise<{ result?: { summary: string }; event: any }>
}

export function makeFake(options: Record<string, unknown> = {}, extra: { version?: string; directory?: string } = {}): Fake {
  const stateRoot = mkdtempSync(join(tmpdir(), 'auto-compact-oc-'))
  const env: Record<string, string | undefined> = { XDG_STATE_HOME: stateRoot }
  const hooks = new Map<string, (e: any) => Promise<void> | void>()
  const commands = new Map<string, (inv: any) => Promise<void>>()
  const calls: Fake['calls'] = { compact: [], generate: [], put: [], remove: [], subscribe: [], synthetic: [], get: [], storage: new Map() }
  const clock = { t: Date.now() }
  const sessions = new Map<string, SessionInfo>()
  const messages = new Map<string, SessionMsg[]>()
  const warnings: string[] = []
  let idSeq = 0

  // Event streams: one per subscribe() call; a test pushes into the newest open one.
  interface Stream {
    queue: PluginEvent[]
    wake: (() => void) | null
    closed: boolean
    failure: Error | null
  }
  const streams: Stream[] = []
  const openStream = (signal?: AbortSignal): AsyncIterable<PluginEvent> => {
    const st: Stream = { queue: [], wake: null, closed: false, failure: null }
    streams.push(st)
    signal?.addEventListener('abort', () => {
      st.closed = true
      st.wake?.()
    })
    return {
      [Symbol.asyncIterator]() {
        return {
          next: async () => {
            while (st.queue.length === 0 && !st.closed && st.failure === null) await new Promise<void>((r) => (st.wake = r))
            if (st.queue.length > 0) return { value: st.queue.shift()!, done: false }
            if (st.failure !== null) {
              const err = st.failure
              st.failure = null
              st.closed = true
              throw err
            }
            return { value: undefined as any, done: true }
          },
        }
      },
    }
  }
  const newest = (): Stream | undefined => [...streams].reverse().find((x) => !x.closed)
  let lastInput: string | undefined

  let handle: PluginHandle | undefined
  const fake: Fake = {
    ctx: undefined as any,
    stateRoot,
    env,
    deps: { env: () => env, home: stateRoot, now: () => clock.t, git: async () => '## main...origin/main (clean)', warn: (l) => warnings.push(l), resubscribeMs: 5 },
    hooks,
    clock,
    advance: (ms) => void (clock.t += ms),
    commands,
    calls,
    sessions,
    messages,
    generateReply: async () => GOOD_REPLY,
    compactImpl: async () => ({ id: `inbox_${++idSeq}` }),
    putImpl: async () => ({}),
    removeImpl: async () => ({}),
    contextGate: null,
    rejectEventType: null,
    endStream: () => {
      const st = newest()
      if (st !== undefined) {
        st.closed = true
        st.wake?.()
      }
    },
    failStream: (err) => {
      const st = newest()
      if (st !== undefined) {
        st.failure = err
        st.wake?.()
      }
    },
    lastInputID: () => lastInput,
    push: (event) => {
      const st = newest()
      if (st === undefined) return // nobody is listening: the host drops it
      st.queue.push(event)
      st.wake?.()
    },
    start: async () => {
      handle = await createPlugin(fake.ctx, fake.deps)
      return handle
    },
    stop: async () => {
      await handle?.cleanup()
      for (const st of streams) {
        st.closed = true
        st.wake?.()
      }
    },
    log: () => {
      try {
        return readFileSync(join(stateRoot, 'auto-compact', 'opencode', 'auto-compact.jsonl'), 'utf8')
          .split('\n')
          .filter((l) => l !== '')
          .map((l) => JSON.parse(l))
      } catch {
        return []
      }
    },
    logOf: (ev) => fake.log().filter((l) => l.ev === ev),
    warnings,
    addSession: (id, more = {}) => {
      sessions.set(id, { id, title: `oc-port-${id}`, model: MODEL, location: { directory: DIR }, ...more })
      if (!messages.has(id)) messages.set(id, [])
    },
    fireStep: async (sessionID, first = false) => {
      await hooks.get('experimental.step')?.({ sessionID, first, messages: [] })
    },
    fireIdle: async (sessionID, opts = {}) => {
      await hooks.get('experimental.idle')?.({ sessionID, background: opts.background ?? [] })
      // Live: the session's step.ended event is delivered about a millisecond after the idle hook.
      if (opts.replayStepEnded !== false) {
        await sleep(1)
        fake.push({ type: 'session.step.ended', data: { sessionID, finish: 'stop', tokens: usage(1) } })
        await settle()
      }
    },
    fireModelRequest: async (sessionID, kind = 'primary', model = MODEL) => {
      await hooks.get('model.request')?.({ sessionID, kind, model, agent: 'build', headers: {} })
    },
    stepEnded: async (sessionID) => {
      fake.push({ type: 'session.step.ended', data: { sessionID, finish: 'tool-calls', tokens: usage(1) } })
      await settle()
    },
    replayCompaction: async (sessionID, opts = {}) => {
      const inputID = opts.inputID ?? lastInput ?? `user_${++idSeq}`
      fake.push({ type: 'session.compaction.started', data: { sessionID, reason: opts.reason ?? 'manual', inputID } })
      await settle()
      const run = await fake.runCompaction(sessionID, opts.hookMessages)
      fake.push({ type: 'session.compaction.ended', data: { sessionID, reason: opts.reason ?? 'manual', text: run.result?.summary ?? 'own summary' } })
      await settle()
      if (opts.refireMessages !== undefined) messages.set(sessionID, opts.refireMessages)
      await fake.fireStep(sessionID)
      return run
    },
    runCompaction: async (sessionID, msgs) => {
      const event: any = {
        sessionID,
        model: MODEL,
        messages: msgs ?? [
          { role: 'user', content: [{ type: 'text', text: 'please fix the bug' }] },
          { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'read', input: { path: 'a.ts' } }] },
          { role: 'tool', content: [{ type: 'tool-result', id: 'c1', name: 'read', result: { type: 'text', value: 'file body' } }] },
          { role: 'assistant', content: [{ type: 'text', text: 'done reading' }] },
        ],
      }
      await hooks.get('compaction')?.(event)
      return { result: event.result, event }
    },
  }

  const asyncOk = <T>(v: T): Promise<T> => Promise.resolve(v)
  fake.ctx = {
    app: { version: extra.version ?? '2.6.4' },
    location: { directory: extra.directory ?? DIR },
    options,
    event: {
      subscribe: (opts) => {
        calls.subscribe.push(opts?.types ?? [])
        if (fake.rejectEventType !== null && (opts?.types ?? []).some((t) => fake.rejectEventType!(t))) {
          throw new Error('unknown event type')
        }
        return openStream(opts?.signal)
      },
    },
    storage: {
      get: async (k) => calls.storage.get(k),
      set: async (k, v) => void calls.storage.set(k, v),
      remove: async (k) => void calls.storage.delete(k),
    },
    command: {
      transform: async (cb) => {
        cb({ add: (d) => void commands.set(d.name, d.execute) })
        return { dispose: async () => {} }
      },
    },
    experimental: {
      generate: {
        text: async (input) => {
          calls.generate.push(input)
          return { text: await fake.generateReply(input.prompt) }
        },
      },
    },
    session: {
      get: async ({ sessionID }) => {
        calls.get.push(sessionID)
        const s = sessions.get(sessionID)
        if (s === undefined) throw new Error('not found')
        return s
      },
      context: async ({ sessionID }) => {
        await fake.contextGate?.()
        return asyncOk({ data: messages.get(sessionID) ?? [] })
      },
      compact: async (input) => {
        calls.compact.push(input)
        const item = await fake.compactImpl(input)
        lastInput = item.id
        return item
      },
      synthetic: async (input) => void calls.synthetic.push(input),
      instructions: {
        entry: {
          put: async (input) => {
            calls.put.push(input)
            return fake.putImpl(input)
          },
          remove: async (input) => {
            calls.remove.push(input)
            return fake.removeImpl(input)
          },
        },
      },
      hook: async (name, cb) => {
        hooks.set(name, cb)
        return { dispose: async () => void hooks.delete(name) }
      },
    },
  }
  return fake
}
