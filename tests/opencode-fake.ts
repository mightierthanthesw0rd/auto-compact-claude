// A fake OpenCode plugin context for the adapter tests (opencode/plugin.ts).
//
// It records every call the adapter makes (compact, generate.text, instructions.entry.put,
// synthetic), keeps per-session messages and session info that a test can change, and lets a
// test fire hooks and push events. Time is real; generate.text answers through a function the
// test sets.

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
  commands: Map<string, (inv: any) => Promise<void>>
  calls: {
    compact: Array<{ sessionID: string; delivery?: string }>
    generate: Array<{ prompt: string; model?: unknown }>
    put: Array<{ sessionID: string; key: string; value: string }>
    synthetic: Array<{ sessionID: string; text: string; description?: string; resume?: boolean }>
    get: string[]
    storage: Map<string, unknown>
  }
  sessions: Map<string, SessionInfo>
  messages: Map<string, SessionMsg[]>
  generateReply: (prompt: string) => Promise<string>
  compactImpl: (input: { sessionID: string; delivery?: string }) => Promise<{ id: string }>
  putImpl: (input: any) => Promise<unknown>
  push: (event: PluginEvent) => void
  start: () => Promise<PluginHandle>
  stop: () => Promise<void>
  log: () => Array<Record<string, any>>
  logOf: (ev: string) => Array<Record<string, any>>
  warnings: string[]
  addSession: (id: string, extra?: Partial<SessionInfo>) => void
  fireStep: (sessionID: string, first?: boolean) => Promise<void>
  fireIdle: (sessionID: string) => Promise<void>
  fireModelRequest: (sessionID: string, kind?: string, model?: any) => Promise<void>
  stepEnded: (sessionID: string) => Promise<void>
  runCompaction: (sessionID: string, messages?: any[]) => Promise<{ result?: { summary: string }; event: any }>
}

export function makeFake(options: Record<string, unknown> = {}, extra: { version?: string; handle?: Fake } = {}): Fake {
  const stateRoot = mkdtempSync(join(tmpdir(), 'auto-compact-oc-'))
  const env: Record<string, string | undefined> = { XDG_STATE_HOME: stateRoot }
  const hooks = new Map<string, (e: any) => Promise<void> | void>()
  const commands = new Map<string, (inv: any) => Promise<void>>()
  const calls: Fake['calls'] = { compact: [], generate: [], put: [], synthetic: [], get: [], storage: new Map() }
  const sessions = new Map<string, SessionInfo>()
  const messages = new Map<string, SessionMsg[]>()
  const warnings: string[] = []
  let idSeq = 0

  // Event stream: a queue the test pushes into.
  const queue: PluginEvent[] = []
  let wake: (() => void) | null = null
  let closed = false
  const stream: AsyncIterable<PluginEvent> = {
    [Symbol.asyncIterator]() {
      return {
        next: async () => {
          while (queue.length === 0 && !closed) await new Promise<void>((r) => (wake = r))
          if (queue.length > 0) return { value: queue.shift()!, done: false }
          return { value: undefined as any, done: true }
        },
      }
    },
  }

  const fake: Fake = {
    ctx: undefined as any,
    stateRoot,
    env,
    deps: { env: () => env, home: stateRoot, git: async () => '## main...origin/main (clean)', warn: (l) => warnings.push(l) },
    hooks,
    commands,
    calls,
    sessions,
    messages,
    generateReply: async () => GOOD_REPLY,
    compactImpl: async () => ({ id: `inbox_${++idSeq}` }),
    putImpl: async () => ({}),
    push: (event) => {
      queue.push(event)
      wake?.()
    },
    start: async () => {
      const handle = await createPlugin(fake.ctx, fake.deps)
      return handle
    },
    stop: async () => {
      closed = true
      wake?.()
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
    fireIdle: async (sessionID) => {
      await hooks.get('experimental.idle')?.({ sessionID, background: [] })
    },
    fireModelRequest: async (sessionID, kind = 'primary', model = MODEL) => {
      await hooks.get('model.request')?.({ sessionID, kind, model, agent: 'build', headers: {} })
    },
    stepEnded: async (sessionID) => {
      fake.push({ type: 'session.step.ended', data: { sessionID, finish: 'tool-calls', tokens: usage(1) } })
      await settle()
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
    location: { directory: DIR },
    options,
    event: { subscribe: () => stream },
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
      context: async ({ sessionID }) => asyncOk({ data: messages.get(sessionID) ?? [] }),
      compact: async (input) => {
        calls.compact.push(input)
        return fake.compactImpl(input)
      },
      synthetic: async (input) => void calls.synthetic.push(input),
      instructions: {
        entry: {
          put: async (input) => {
            calls.put.push(input)
            return fake.putImpl(input)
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
