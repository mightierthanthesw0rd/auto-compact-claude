// Commit 4c: host-adapter tests for claude-code/register.ts (the v1.0.0 redesign).
//
// `claude-code/register.ts` imports `{ atom, read, update }` from 'claude-code', a host-provided
// virtual module with no copy on disk. Before importing the adapter we mock that module
// with `mock.module` (a tiny Map-backed store keyed by `${plugin}:${key}`), then load the
// adapter via a top-level `await import(...)` so the mock is always registered first.
//
// Every test builds a fresh harness: a fake `on` registry that captures the registered
// hooks, a fake `$` (EngineInterface) with a controllable clock and timer list, controllable
// `session`/`model.fork`/`fs`/`process`/`env`/`command`/`ui` behavior, and helpers to fire
// hooks, advance the fake clock, and drain microtasks. `register()` is called per test, which
// resets the adapter's module-level state (per-turn counter, trigger state, ...).
//
// No DOM/Node globals: the flush helper awaits `Promise.resolve()` in a loop instead of
// setTimeout (tsconfig lib is es2023, no DOM/Node timers).

import { describe, expect, mock, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import type { On, PluginOptions } from 'claude-code'

// --- The 'claude-code' mock -----------------------------------------------------------

// One Map stands in for the host's UI-state store, keyed by `${def.plugin}:${def.key}`.
const atomStore = new Map<string, unknown>()
const atomKey = (ref: { plugin: string; key: string }): string => `${ref.plugin}:${ref.key}`

mock.module('claude-code', () => ({
  atom: (ref: { plugin: string; key: string }, initial: unknown) => ({ ref, initial }),
  read: async (
    _api: unknown,
    def: { ref: { plugin: string; key: string }; initial: unknown },
  ): Promise<unknown> => {
    const k = atomKey(def.ref)
    return atomStore.has(k) ? atomStore.get(k) : def.initial
  },
  update: async (
    _api: unknown,
    def: { ref: { plugin: string; key: string }; initial: unknown },
    apply: (prev: unknown) => unknown,
  ): Promise<unknown> => {
    const k = atomKey(def.ref)
    const next = apply(atomStore.has(k) ? atomStore.get(k) : def.initial)
    atomStore.set(k, next)
    return next
  },
}))

const { register, PLUGIN_VERSION, PAUSE_COMMAND, THRESHOLDS_COMMAND, COMPACT_LAUNCH_DELAY_MS } = await import(
  '../claude-code/register'
)

// The hooks runtime provides `h` (the JSX factory) as a global; bun has no such
// global, so the ui.render tests would hit a ReferenceError. Install a plain-data
// stand-in once, at module load: register.ts resolves `h` by name at call time, so
// anything set on globalThis before the hook fires is what it uses.
interface FakeNode {
  tag: unknown
  props: unknown
  children: unknown[]
}
const textsOf = (node: unknown): string[] => {
  if (typeof node === 'string') return [node]
  if (node === null || typeof node !== 'object') return []
  const n = node as FakeNode
  if (!Array.isArray(n.children)) return []
  return n.children.flatMap(textsOf)
}
;(globalThis as Record<string, unknown>).h = (
  tag: unknown,
  props: unknown,
  ...children: unknown[]
): FakeNode => ({ tag, props, children })

// --- Shared fixture types and values --------------------------------------------------

type Msg = {
  role: 'user' | 'assistant'
  text: string
  toolUses: readonly { tool_use_id: string; tool: string; input: Record<string, unknown> }[]
  toolResults?: readonly { tool_use_id: string; text: string; isError: boolean }[]
}

type CompactInput = {
  trigger: 'manual' | 'auto' | 'plugin' | 'precompute'
  agentId?: string
  instructions?: string
  messages: readonly Msg[]
}

type CompactOut = { messages?: readonly Msg[]; skip?: string }

type Usage = {
  input_tokens: number
  output_tokens: number
  cache_read_input_tokens: number
  cache_creation_input_tokens: number
}

const ZERO_USAGE: Usage = {
  input_tokens: 0,
  output_tokens: 0,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
}

type ForkCall = { req: { prompt: string; effort?: unknown }; opts?: { signal?: AbortSignal } }
type ForkImpl = (req: { prompt: string; effort?: unknown }, opts?: { signal?: AbortSignal }) => Promise<unknown>

// A handoff reply that passes isValidHandoff: over MIN_HANDOFF_CHARS with expected headings,
// split by the delimiter into a usable Part 1 and Part 2.
const PART1 = [
  '## Task State',
  'The v1.0.0 redesign is mid-build. The host adapter wires the pure trigger machine and the handoff flow.',
  '## Next',
  'Continue on go: land the remaining test suites for the adapter.',
  'Padding to keep Part 1 comfortably above the minimum handoff length the validator requires.',
  'More plain prose so the length check never depends on one long line.',
].join('\n')
const PART2 = '## Session rules\n- 2026-12-17: keep the handoff files in the scratchpad folder.'
const VALID_HANDOFF_TEXT = `${PART1}\n\n=====SESSION-RULES.md=====\n\n${PART2}`

const validHandoffFork: ForkImpl = async () => ({
  isAnswered: true,
  text: VALID_HANDOFF_TEXT,
  usage: ZERO_USAGE,
})

// A fork that answers the safety check with SAFE and the handoff ask with a valid
// handoff, discriminating on the prompt: for driving Path 1 end to end.
const smartFork: ForkImpl = async (req) => {
  if (req.prompt.includes('safely be compacted')) {
    return { isAnswered: true, text: 'SAFE', usage: ZERO_USAGE }
  }
  return { isAnswered: true, text: VALID_HANDOFF_TEXT, usage: ZERO_USAGE }
}

// A fork that waits for its signal to abort, then resolves the given (aborted) result:
// what the host does when Escape or the plugin's own timer cuts the call.
const waitAbortThen = (result: unknown): ForkImpl =>
  (_req, opts) =>
    new Promise<unknown>((resolve) => {
      const signal = opts?.signal
      if (signal === undefined || signal.aborted) {
        resolve(result)
        return
      }
      signal.addEventListener('abort', () => resolve(result), { once: true })
    })

// A turn-end transcript: trailing assistant messages after the last user message.
const TURN_END_MESSAGES: readonly Msg[] = [
  { role: 'user', text: 'please carry on with the work', toolUses: [] },
  { role: 'assistant', text: 'I am reading the adapter code now.', toolUses: [] },
]

// A mid-turn transcript: the last message carries tool results, so extractTrailing takes
// the mid-turn path and the assistant + result messages form the suffix.
const MID_TURN_MESSAGES: readonly Msg[] = [
  { role: 'user', text: 'run the tests', toolUses: [] },
  { role: 'assistant', text: 'Running them.', toolUses: [{ tool_use_id: 't1', tool: 'Bash', input: { cmd: 'bun test' } }] },
  { role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: 't1', text: '3 passed', isError: false }] },
]

const SCRATCH = '/tmp/t/scratch'
const HANDOFF_DIR = `${SCRATCH}/auto-compact`

// --- The harness ----------------------------------------------------------------------

interface TimerRec {
  dueMs: number
  fn: () => void
  canceled: boolean
  fired: boolean
}

interface CapturedHook {
  pattern: string
  matcher: Record<string, unknown> | undefined
  hook: (api: unknown, e: unknown, next: (e?: unknown) => Promise<unknown>) => unknown
}

interface NextCall {
  pattern: string
  e: unknown
}

interface Harness {
  // controllable state
  env: Record<string, string | undefined>
  forkImpl: ForkImpl
  forkCalls: ForkCall[]
  commandCalls: { command: string }[]
  // What the fake $.command.run does beyond recording the call. Default: a plain
  // { exitCode: 0 } answer. Tests replace it to fire session.compact (an own
  // compaction) or to make the command refuse.
  commandBehavior: (req: { command: string }) => Promise<{ exitCode: number; text: string }>
  debugLines: string[]
  toasts: string[]
  nextCalls: NextCall[]
  nextResult: unknown
  nextError: Error | null
  surfaces: string[]
  usageTokens: number
  sessionInfo: { transcriptPath: string; scratchpadDir?: string } | null
  files: Map<string, string>
  // Optional failure injectors for the fake fs: a predicate that returns true for a
  // path (rename: from and to) makes that call throw, so a test can simulate a
  // rotation, write or read failure.
  fsFail: {
    rename: ((from: string, to: string) => boolean) | null
    write: ((path: string) => boolean) | null
    read: ((path: string) => boolean) | null
  }
  processCalls: string[][]
  // actions
  register(options?: PluginOptions): void
  fire(pattern: string, e: unknown): Promise<unknown>
  fireCompact(e: CompactInput): Promise<CompactOut>
  advanceMs(ms: number): Promise<void>
  fireAllTimers(): Promise<void>
  flush(rounds?: number): Promise<void>
  waitFor(pred: () => boolean, what: string): Promise<void>
  waitForLine(re: RegExp): Promise<string>
  pendingTimers(): TimerRec[]
}

function createHarness(): Harness {
  const now = { ms: 1_700_000_000_000 }
  const timers: TimerRec[] = []
  const h: Harness = {
    env: {},
    forkImpl: validHandoffFork,
    forkCalls: [],
    commandCalls: [],
    commandBehavior: async () => ({ exitCode: 0, text: 'Compacted.' }),
    debugLines: [],
    toasts: [],
    nextCalls: [],
    nextResult: { messages: [] },
    nextError: null,
    surfaces: [],
    usageTokens: 210_000,
    sessionInfo: { transcriptPath: '/tmp/t/transcript.jsonl', scratchpadDir: SCRATCH },
    files: new Map<string, string>(),
    fsFail: { rename: null, write: null, read: null },
    processCalls: [],
    register: () => undefined,
    fire: () => Promise.reject(new Error('not wired')),
    fireCompact: () => Promise.reject(new Error('not wired')),
    advanceMs: () => Promise.reject(new Error('not wired')),
    fireAllTimers: () => Promise.reject(new Error('not wired')),
    flush: () => Promise.reject(new Error('not wired')),
    waitFor: () => Promise.reject(new Error('not wired')),
    waitForLine: () => Promise.reject(new Error('not wired')),
    pendingTimers: () => timers.filter((t) => !t.canceled && !t.fired),
  }

  const flush = async (rounds = 50): Promise<void> => {
    for (let i = 0; i < rounds; i++) await Promise.resolve()
  }

  // The fake `on`: captures (pattern, matcher?, hook) in registration order. register()
  // only ever calls it with the two or three-argument forms it declares.
  const captured: CapturedHook[] = []
  const onFn = ((...args: unknown[]) => {
    const pattern = args[0]
    if (typeof pattern !== 'string') throw new Error('on() pattern must be a string')
    const second = args[1]
    let matcher: Record<string, unknown> | undefined
    let hook: unknown
    if (typeof second === 'function') {
      hook = second
    } else {
      matcher = second as Record<string, unknown>
      hook = args[2]
    }
    if (typeof hook !== 'function') throw new Error(`no hook function for ${pattern}`)
    captured.push({
      pattern,
      matcher,
      hook: hook as (api: unknown, e: unknown, next: (e?: unknown) => Promise<unknown>) => unknown,
    })
  }) as unknown as On

  const dirExists = (p: string): boolean => {
    const prefix = `${p.replace(/\/+$/, '')}/`
    for (const key of h.files.keys()) if (key.startsWith(prefix)) return true
    return false
  }

  // The fake `$`: every noun the adapter touches, backed by the controllable state above.
  const api = {
    clock: {
      now: async (): Promise<number> => now.ms,
      after: (ms: number, fn: () => void): { cancel: () => void } => {
        const rec: TimerRec = { dueMs: now.ms + ms, fn, canceled: false, fired: false }
        timers.push(rec)
        return {
          cancel: (): void => {
            rec.canceled = true
          },
        }
      },
    },
    session: {
      surfaces: async (): Promise<string[]> => [...h.surfaces],
      usage: async (): Promise<{ context: { tokens: number } }> => ({ context: { tokens: h.usageTokens } }),
      info: async (): Promise<{ transcriptPath: string; scratchpadDir?: string } | null> => h.sessionInfo,
    },
    model: {
      fork: (req: { prompt: string; effort?: unknown }, opts?: { signal?: AbortSignal }): Promise<unknown> => {
        h.forkCalls.push({ req, opts })
        return h.forkImpl(req, opts)
      },
    },
    fs: {
      exists: async (p: string): Promise<boolean> => h.files.has(p) || dirExists(p),
      list: async (dir: string): Promise<{ name: string; kind: string; size: number; mtimeMs: number }[]> => {
        const prefix = `${dir.replace(/\/+$/, '')}/`
        const entries: { name: string; kind: string; size: number; mtimeMs: number }[] = []
        for (const [p, content] of h.files) {
          if (!p.startsWith(prefix)) continue
          const rest = p.slice(prefix.length)
          if (rest.includes('/')) continue
          entries.push({ name: rest, kind: 'file', size: content.length, mtimeMs: 1_700_000_000_000 })
        }
        return entries
      },
      read: async (p: string): Promise<string> => {
        const fail = h.fsFail.read
        if (fail !== null && fail(p)) throw new Error(`injected read failure: ${p}`)
        const v = h.files.get(p)
        if (v === undefined) throw new Error(`ENOENT: ${p}`)
        return v
      },
      write: async (p: string, content: string): Promise<void> => {
        const fail = h.fsFail.write
        if (fail !== null && fail(p)) throw new Error(`injected write failure: ${p}`)
        h.files.set(p, content)
      },
      rename: async (from: string, to: string): Promise<void> => {
        const fail = h.fsFail.rename
        if (fail !== null && fail(from, to)) throw new Error(`injected rename failure: ${from} -> ${to}`)
        const v = h.files.get(from)
        if (v === undefined) throw new Error(`ENOENT: ${from}`)
        h.files.delete(from)
        h.files.set(to, v)
      },
      stat: async (p: string): Promise<{ kind: string; size: number; mtimeMs: number; isLink: boolean }> => {
        const v = h.files.get(p)
        if (v === undefined) throw new Error(`ENOENT: ${p}`)
        return { kind: 'file', size: v.length, mtimeMs: 1_700_000_000_000, isLink: false }
      },
    },
    process: {
      run: async (args: readonly string[]): Promise<{ exitCode: number; stdout: string; stderr: string }> => {
        h.processCalls.push([...args])
        if (args[0] === 'git') return { exitCode: 0, stdout: '## main\n', stderr: '' }
        return { exitCode: 0, stdout: '', stderr: '' }
      },
    },
    env: {
      get: async (name: string): Promise<string | undefined> => h.env[name],
    },
    command: {
      run: async (req: { command: string }): Promise<{ exitCode: number; text: string }> => {
        h.commandCalls.push({ command: req.command })
        return h.commandBehavior(req)
      },
    },
    ui: {
      log: (text: string): void => {
        h.debugLines.push(text)
      },
      toast: (text: string): void => {
        h.toasts.push(text)
      },
      resolve: (): { Box: string; Text: string } => ({ Box: 'Box', Text: 'Text' }),
    },
  }

  const fire = async (pattern: string, e: unknown): Promise<unknown> => {
    // A hook with a `command` matcher (pause, thresholds) only answers its own command.
    const entry = captured.find(
      (c) =>
        c.pattern === pattern &&
        (c.matcher?.command === undefined || c.matcher.command === (e as { command?: unknown }).command),
    )
    if (entry === undefined) throw new Error(`no hook registered for ${pattern}`)
    const next = async (nextE?: unknown): Promise<unknown> => {
      h.nextCalls.push({ pattern, e: nextE })
      if (h.nextError !== null) throw h.nextError
      return h.nextResult
    }
    return await entry.hook(api, e, next)
  }

  const advanceMs = async (ms: number): Promise<void> => {
    now.ms += ms
    for (;;) {
      const due = timers
        .filter((t) => !t.canceled && !t.fired && t.dueMs <= now.ms)
        .sort((a, b) => a.dueMs - b.dueMs)[0]
      if (due === undefined) break
      due.fired = true
      due.fn()
      await flush()
    }
  }

  const fireAllTimers = async (): Promise<void> => {
    for (;;) {
      const next = timers
        .filter((t) => !t.canceled && !t.fired)
        .sort((a, b) => a.dueMs - b.dueMs)[0]
      if (next === undefined) break
      next.fired = true
      now.ms = Math.max(now.ms, next.dueMs)
      next.fn()
      await flush()
    }
  }

  const waitFor = async (pred: () => boolean, what: string): Promise<void> => {
    for (let i = 0; i < 200; i++) {
      if (pred()) return
      await flush(5)
    }
    throw new Error(`timed out waiting for ${what}`)
  }

  const waitForLine = async (re: RegExp): Promise<string> => {
    await waitFor(() => h.debugLines.some((l) => re.test(l)), `debug line matching ${re}`)
    const line = h.debugLines.find((l) => re.test(l))
    if (line === undefined) throw new Error(`debug line matching ${re} vanished`)
    return line
  }

  h.register = (options: PluginOptions = {}): void => {
    atomStore.clear()
    captured.length = 0
    register(onFn, options)
  }
  h.fire = fire
  h.fireCompact = (e: CompactInput): Promise<CompactOut> => fire('session.compact', e) as Promise<CompactOut>
  h.advanceMs = advanceMs
  h.fireAllTimers = fireAllTimers
  h.flush = flush
  h.waitFor = waitFor
  h.waitForLine = waitForLine

  return h
}

// --- Small assertion helpers ----------------------------------------------------------

const startSession = async (h: Harness, over: { isInteractive?: boolean; surface?: string | null } = {}): Promise<void> => {
  await h.fire('session.start', {
    cwd: '/work',
    surface: over.surface === undefined ? 'terminal' : over.surface,
    isInteractive: over.isInteractive === undefined ? true : over.isInteractive,
  })
}

const compactNextCalls = (h: Harness): NextCall[] => h.nextCalls.filter((c) => c.pattern === 'session.compact')

const endMainTurn = async (h: Harness, turnId: string): Promise<void> => {
  await h.fire('turn.complete', { answer: '', durationMs: 5, isAborted: false, turnId, reason: 'answer' })
}

const linesWith = (h: Harness, re: RegExp): string[] => h.debugLines.filter((l) => re.test(l))

// --- Tests ----------------------------------------------------------------------------

describe('PLUGIN_VERSION', () => {
  test('matches the version in .claude-plugin/plugin.json', () => {
    const manifest = JSON.parse(
      readFileSync(new URL('../.claude-plugin/plugin.json', (import.meta as { url: string }).url), 'utf8'),
    ) as { version: string }
    expect(PLUGIN_VERSION).toBe(manifest.version)
  })
})

describe('session.compact: the fork path', () => {
  test('valid handoff at turn end: writes and rotates the files, returns [handoffMessage], forks without effort', async () => {
    const h = createHarness()
    // An existing snapshot on disk, so a successful run must rotate it to handoff.prev1.md.
    h.files.set(`${HANDOFF_DIR}/handoff.md`, 'OLD HANDOFF')
    h.register()
    await startSession(h)

    const res = await h.fireCompact({ trigger: 'auto', messages: TURN_END_MESSAGES })

    // The session receives exactly the handoff message at turn end.
    expect(res.messages).toHaveLength(1)
    const msg = res.messages?.[0]
    expect(msg?.role).toBe('user')
    expect(msg?.text).toContain('[auto-compact] handoff written at')
    expect(msg?.text).toContain(PART1)
    expect(msg?.text).toContain(PART2)

    // Files: rotation happened, the new snapshot and the rules are on disk.
    expect(h.files.get(`${HANDOFF_DIR}/handoff.md`)).toBe(PART1)
    expect(h.files.get(`${HANDOFF_DIR}/handoff.prev1.md`)).toBe('OLD HANDOFF')
    expect(h.files.get(`${HANDOFF_DIR}/session-rules.md`)).toBe(PART2)

    // The built-in compaction was never asked for.
    expect(compactNextCalls(h)).toHaveLength(0)

    // The fork happened once, with no effort field, on an un-aborted signal.
    expect(h.forkCalls).toHaveLength(1)
    const call = h.forkCalls[0]
    expect(call?.req.effort).toBeUndefined()
    expect(call?.opts?.signal).toBeDefined()
    expect(call?.opts?.signal?.aborted).toBe(false)

    // The full Path 2 trace, in order of what each line proves.
    expect(linesWith(h, /event=compact\.entry .*path=fork/)).toHaveLength(1)
    expect(linesWith(h, /event=compact\.gather /)).toHaveLength(1)
    expect(linesWith(h, /event=compact\.fork .*result=answered .*validHandoff=true/)).toHaveLength(1)
    expect(linesWith(h, /event=compact\.files .*rotation=ok handoff=ok rules=written/)).toHaveLength(1)
    expect(linesWith(h, /event=compact\.return .*kind=handoff .*nextResult=none pointerAdded=false/)).toHaveLength(1)
  })

  test('mid-turn compaction appends the in-flight tool-call messages after the handoff message', async () => {
    const h = createHarness()
    h.register()
    await startSession(h)

    const res = await h.fireCompact({ trigger: 'auto', messages: MID_TURN_MESSAGES })

    // [handoffMessage, ...midTurnSuffix]: the suffix is the original assistant + result rows.
    expect(res.messages).toHaveLength(3)
    expect(res.messages?.[0]?.text).toContain('[auto-compact] handoff written at')
    expect(res.messages?.[1]).toBe(MID_TURN_MESSAGES[1])
    expect(res.messages?.[2]).toBe(MID_TURN_MESSAGES[2])
    // The gather line proves the mid-turn extraction ran: 2 suffix messages, 1 tool result.
    expect(linesWith(h, /event=compact\.gather .*suffixCount=2 toolResultCount=1/)).toHaveLength(1)
  })
})

describe('session.compact: failure paths', () => {
  test('the own-handoff timeout aborts the fork and falls back with a pointer message and a toast', async () => {
    const h = createHarness()
    h.env['AUTO_COMPACT_TEST_HANDOFF_TIMEOUT_MS'] = '50'
    h.forkImpl = waitAbortThen({ isAnswered: false, reason: 'aborted', usage: ZERO_USAGE })
    h.register()
    await startSession(h)

    // The compaction is in flight (blocked in the fork); fire the 50 ms timer under it.
    const pending = h.fireCompact({ trigger: 'auto', messages: TURN_END_MESSAGES })
    await h.waitFor(() => h.forkCalls.length === 1, 'the handoff fork to start')
    await h.advanceMs(50)
    const res = await pending

    expect(linesWith(h, /event=test\.override env=AUTO_COMPACT_TEST_HANDOFF_TIMEOUT_MS value=50/)).toHaveLength(1)
    expect(linesWith(h, /event=compact\.fork .*result=aborted abortBy=timer/)).toHaveLength(1)

    // The built-in compaction ran, and the pointer message stands in for it.
    expect(compactNextCalls(h)).toHaveLength(1)
    expect(res.messages).toHaveLength(1)
    expect(res.messages?.[0]?.text).toContain('[auto-compact] no handoff this time (handoff-timeout)')
    expect(h.toasts).toEqual(['auto-compact: handoff failed (handoff-timeout); used built-in compaction'])

    expect(linesWith(h, /event=compact\.return .*kind=fallback .*reason=handoff-timeout nextResult=compacted pointerAdded=true/)).toHaveLength(1)
  })

  test('an external abort (Escape) returns { skip: "aborted" } and leaves Path 1 and the per-turn counter alone', async () => {
    const h = createHarness()
    // The host answers "aborted" on its own: no timer ever fires.
    h.forkImpl = async () => ({ isAnswered: false, reason: 'aborted', usage: ZERO_USAGE })
    h.register()
    await startSession(h)

    // Path 1 state to survive: a countdown armed by a turn end above the soft threshold.
    await endMainTurn(h, 't1')
    expect(linesWith(h, /event=trigger\.countdown .*action=start/)).toHaveLength(1)
    const pendingBefore = h.pendingTimers().length

    const res = await h.fireCompact({ trigger: 'auto', messages: TURN_END_MESSAGES })

    expect(res).toEqual({ skip: 'aborted' })
    expect(compactNextCalls(h)).toHaveLength(0)
    expect(h.toasts).toHaveLength(0)
    expect(linesWith(h, /event=compact\.fork .*result=aborted abortBy=external/)).toHaveLength(1)
    expect(linesWith(h, /event=compact\.return .*kind=skip-aborted/)).toHaveLength(1)

    // Path 1 state was NOT reset: the countdown timer is still pending, nothing cancelled it.
    expect(h.pendingTimers()).toHaveLength(pendingBefore)
    expect(linesWith(h, /event=trigger\.countdown .*action=cancel/)).toHaveLength(0)

    // M-4: the countdown banner is restored, not cleared to null — the "writing the
    // handoff…" banner set at the compaction's start is replaced by the countdown text.
    expect(atomStore.get('auto-compact:banner')).toBe(
      'auto-compact: 210k tokens — compacting in 20s (/auto-compact:pause to pause)',
    )

    // perTurnCompactions was NOT incremented: a later compaction in the same turn still forks.
    h.forkImpl = validHandoffFork
    const res2 = await h.fireCompact({ trigger: 'auto', messages: TURN_END_MESSAGES })
    expect(h.forkCalls).toHaveLength(2)
    expect(res2.messages).toHaveLength(1)
  })

  test('a fallback whose next(e) answers { skip } passes it through unchanged, with no toast, counter bump, or loop-guard arm', async () => {
    const h = createHarness()
    h.forkImpl = async () => ({
      isAnswered: false,
      reason: 'api-error',
      status: 500,
      error: 'server_error',
      usage: ZERO_USAGE,
    })
    h.nextResult = { skip: 'blocked-by-precompact' }
    h.register()
    await startSession(h)

    const res = await h.fireCompact({ trigger: 'auto', messages: TURN_END_MESSAGES })

    // The skip is returned as-is: no pointer, no toast, no compact.completed.
    expect(res).toEqual({ skip: 'blocked-by-precompact' })
    expect(h.toasts).toHaveLength(0)
    expect(linesWith(h, /event=compact\.return .*kind=fallback .*nextResult=skip pointerAdded=false/)).toHaveLength(1)

    // Path 1 loop guard NOT armed: a turn end above the soft threshold still starts a
    // countdown (an armed guard would only set a baseline here).
    await h.fire('turn.start', { text: 'again', turnId: 't2' })
    await endMainTurn(h, 't2')
    expect(linesWith(h, /event=trigger\.loop_guard/)).toHaveLength(0)
    expect(linesWith(h, /event=trigger\.countdown .*action=start/)).toHaveLength(1)

    // perTurnCompactions NOT incremented: a further compaction in the same turn still forks.
    h.forkImpl = validHandoffFork
    const res2 = await h.fireCompact({ trigger: 'auto', messages: TURN_END_MESSAGES })
    expect(h.forkCalls).toHaveLength(2)
    expect(res2.messages).toHaveLength(1)
    const entryLines = linesWith(h, /event=compact\.entry /)
    expect(entryLines).toHaveLength(2)
    expect(entryLines[1]).toContain('turnCount=0 path=fork')
  })

  test('a fallback whose next(e) rejects logs nextResult=rejected and rethrows without side effects', async () => {
    const h = createHarness()
    h.forkImpl = async () => ({
      isAnswered: false,
      reason: 'nothing-to-fork',
      usage: ZERO_USAGE,
    })
    h.register()
    await startSession(h)
    h.nextError = new Error('Not enough messages to compact.')

    let caught: unknown = null
    try {
      await h.fireCompact({ trigger: 'manual', messages: [] })
    } catch (err) {
      caught = err
    }

    expect(caught instanceof Error).toBe(true)
    expect((caught as Error).message).toBe('Not enough messages to compact.')
    // I-1: next was called exactly once — the guarded-next in the session.compact
    // registration must not call it a second time after the fallback's rejection.
    expect(compactNextCalls(h)).toHaveLength(1)
    expect(h.toasts).toHaveLength(0)
    expect(
      linesWith(
        h,
        /event=compact\.return .*kind=fallback messages=0 reason=nothing-to-fork nextResult=rejected pointerAdded=false/,
      ),
    ).toHaveLength(1)
    expect(linesWith(h, /event=trigger\.loop_guard/)).toHaveLength(0)
  })

  // I-1: the same single-next guarantee on the mid-turn loop guard's fallback path.
  test('a mid-turn-loop-guard fallback whose next(e) rejects calls next once and logs one rejected compact.return', async () => {
    const h = createHarness()
    h.register()
    await startSession(h)

    // 1st compaction of the turn: forks and succeeds (no next call).
    const r1 = await h.fireCompact({ trigger: 'auto', messages: TURN_END_MESSAGES })
    expect(r1.messages).toHaveLength(1)
    expect(compactNextCalls(h)).toHaveLength(0)

    // 2nd compaction in the same turn: loop-guard fallback; next(e) rejects.
    h.nextError = new Error('Not enough messages to compact.')
    let caught: unknown = null
    try {
      await h.fireCompact({ trigger: 'auto', messages: TURN_END_MESSAGES })
    } catch (err) {
      caught = err
    }
    expect(caught instanceof Error).toBe(true)
    expect((caught as Error).message).toBe('Not enough messages to compact.')
    // Exactly one next call overall (the successful fork path never called next), and
    // exactly one compact.return line carrying nextResult=rejected.
    expect(compactNextCalls(h)).toHaveLength(1)
    expect(linesWith(h, /event=compact\.return /)).toHaveLength(2)
    expect(linesWith(h, /event=compact\.return .*nextResult=rejected/)).toHaveLength(1)
    expect(linesWith(h, /event=compact\.entry .*turnCount=1 path=loop-guard-fallback/)).toHaveLength(1)
  })

  test('a precompute trigger skips without forking, calling next, or notifying Path 1', async () => {
    const h = createHarness()
    h.register()
    await startSession(h)

    const res = await h.fireCompact({ trigger: 'precompute', messages: TURN_END_MESSAGES })

    expect(res).toEqual({ skip: 'precompute' })
    expect(h.forkCalls).toHaveLength(0)
    expect(compactNextCalls(h)).toHaveLength(0)
    expect(linesWith(h, /event=compact\.entry .*path=precompute-skip/)).toHaveLength(1)
    expect(linesWith(h, /event=compact\.precompute .*action=skip/)).toHaveLength(1)

    // Path 1 was not told anything happened: with no compaction completed, the loop guard
    // stays disarmed and a turn end above the soft threshold starts the countdown.
    await h.fire('turn.start', { text: 'again', turnId: 't1' })
    await endMainTurn(h, 't1')
    expect(linesWith(h, /event=trigger\.loop_guard/)).toHaveLength(0)
    expect(linesWith(h, /event=trigger\.countdown .*action=start/)).toHaveLength(1)
  })

  test('perTurnCompactions guards mid-turn compaction until the main agent starts a new turn', async () => {
    const h = createHarness()
    h.register()
    await startSession(h)

    // 1st compaction of the turn: forks and succeeds.
    const r1 = await h.fireCompact({ trigger: 'auto', messages: TURN_END_MESSAGES })
    expect(r1.messages).toHaveLength(1)
    expect(h.forkCalls).toHaveLength(1)

    // 2nd compaction in the same turn: the loop guard falls back without forking.
    const r2 = await h.fireCompact({ trigger: 'auto', messages: TURN_END_MESSAGES })
    expect(h.forkCalls).toHaveLength(1)
    expect(linesWith(h, /event=compact\.entry .*turnCount=1 path=loop-guard-fallback/)).toHaveLength(1)
    expect(r2.messages).toHaveLength(1)
    expect(r2.messages?.[0]?.text).toContain('no handoff this time (mid-turn-loop-guard)')
    expect(h.toasts.some((t) => t.includes('handoff failed (mid-turn-loop-guard)'))).toBe(true)
    expect(
      linesWith(h, /event=compact\.return .*kind=fallback .*reason=mid-turn-loop-guard nextResult=compacted pointerAdded=true/),
    ).toHaveLength(1)

    // A subagent's turn events do NOT reset the guard.
    await h.fire('turn.start', { text: 'sub', turnId: 't2', agentId: 'sub-1' })
    await h.fire('turn.complete', { answer: '', durationMs: 5, isAborted: false, turnId: 't2', agentId: 'sub-1', reason: 'answer' })
    await h.fireCompact({ trigger: 'auto', messages: TURN_END_MESSAGES })
    expect(h.forkCalls).toHaveLength(1)
    expect(linesWith(h, /path=loop-guard-fallback/)).toHaveLength(2)

    // The main agent's turn.start resets it: the next compaction forks again.
    await h.fire('turn.start', { text: 'main', turnId: 't3' })
    const r4 = await h.fireCompact({ trigger: 'auto', messages: TURN_END_MESSAGES })
    expect(h.forkCalls).toHaveLength(2)
    expect(r4.messages).toHaveLength(1)
    const entryLines = linesWith(h, /event=compact\.entry /)
    expect(entryLines).toHaveLength(4)
    expect(entryLines[3]).toContain('turnCount=0 path=fork')
  })
})

describe('active() re-evaluation', () => {
  test('a headless session with no surface passes compaction through until a surface attaches', async () => {
    const h = createHarness()
    h.surfaces = []
    h.register()
    await startSession(h, { isInteractive: false, surface: null })

    // No surface: session.compact passes through to next(e) untouched.
    h.nextResult = { messages: [{ role: 'user', text: 'builtin summary', toolUses: [] }] }
    const r1 = await h.fireCompact({ trigger: 'auto', messages: TURN_END_MESSAGES })
    expect(r1).toEqual(h.nextResult)
    expect(h.forkCalls).toHaveLength(0)
    expect(linesWith(h, /event=compact\.entry .*present=false turnCount=0 path=no-surface-passthrough/)).toHaveLength(1)

    // A turn end above the soft threshold starts no countdown while detached.
    await h.fire('turn.start', { text: 'hi', turnId: 't1' })
    await endMainTurn(h, 't1')
    expect(linesWith(h, /event=trigger\.countdown/)).toHaveLength(0)

    // A surface attaches: the very next compaction forks, and from then on the trigger
    // runs again (past the loop-guard baseline the successful compaction armed).
    h.surfaces = ['desktop']
    const r2 = await h.fireCompact({ trigger: 'auto', messages: TURN_END_MESSAGES })
    expect(h.forkCalls).toHaveLength(1)
    expect(r2.messages).toHaveLength(1)
    expect(linesWith(h, /event=compact\.entry .*present=true turnCount=0 path=fork/)).toHaveLength(1)

    await h.fire('turn.start', { text: 'again', turnId: 't2' })
    h.usageTokens = 210_000
    await endMainTurn(h, 't2')
    expect(linesWith(h, /event=trigger\.loop_guard .*action=baseline/)).toHaveLength(1)
    h.usageTokens = 300_000
    await h.fire('turn.complete', { answer: '', durationMs: 5, isAborted: false, turnId: 't3', reason: 'answer' })
    expect(linesWith(h, /event=trigger\.countdown .*action=start/)).toHaveLength(1)
  })
})

describe('AUTO_COMPACT_TEST_* overrides', () => {
  test('FORCE_REPLY=not-handoff replaces a valid answered reply and falls back as invalid-handoff', async () => {
    const h = createHarness()
    h.env['AUTO_COMPACT_TEST_FORCE_REPLY'] = 'not-handoff'
    h.register()
    await startSession(h)

    const res = await h.fireCompact({ trigger: 'auto', messages: TURN_END_MESSAGES })

    expect(linesWith(h, /event=test\.override env=AUTO_COMPACT_TEST_FORCE_REPLY value=not-handoff/)).toHaveLength(1)
    expect(h.forkCalls).toHaveLength(1)
    expect(linesWith(h, /event=compact\.return .*kind=fallback .*reason=invalid-handoff nextResult=compacted pointerAdded=true/)).toHaveLength(1)
    expect(res.messages).toHaveLength(1)
    expect(res.messages?.[0]?.text).toContain('no handoff this time (invalid-handoff)')
    expect(h.toasts.some((t) => t.includes('handoff failed (invalid-handoff)'))).toBe(true)
  })

  test('FORCE_REPLY=empty converts an answered fork reply into an empty-reply fallback', async () => {
    const h = createHarness()
    h.env['AUTO_COMPACT_TEST_FORCE_REPLY'] = 'empty'
    h.register()
    await startSession(h)

    const res = await h.fireCompact({ trigger: 'auto', messages: TURN_END_MESSAGES })

    expect(linesWith(h, /event=test\.override env=AUTO_COMPACT_TEST_FORCE_REPLY value=empty/)).toHaveLength(1)
    expect(linesWith(h, /event=compact\.fork .*result=empty-reply abortBy=none/)).toHaveLength(1)
    expect(linesWith(h, /event=compact\.return .*kind=fallback .*reason=empty-reply nextResult=compacted pointerAdded=true/)).toHaveLength(1)
    expect(res.messages).toHaveLength(1)
    expect(res.messages?.[0]?.text).toContain('no handoff this time (empty-reply)')
  })

  test('CHECK_TIMEOUT_MS=25 aborts the safety-check fork, logs the timeout, backs off, and runs no command', async () => {
    const h = createHarness()
    h.env['AUTO_COMPACT_TEST_CHECK_TIMEOUT_MS'] = '25'
    h.forkImpl = waitAbortThen({ isAnswered: false, reason: 'aborted', usage: ZERO_USAGE })
    // No countdown: a turn end above the soft threshold goes straight to the check.
    h.register({ countdownSeconds: 0 })
    await startSession(h)

    await endMainTurn(h, 't1')
    await h.waitFor(() => h.forkCalls.length === 1, 'the safety-check fork to start')
    await h.advanceMs(25)
    // The state line lands after check.end once the verdict is dispatched.
    await h.waitForLine(/event=trigger\.state .*cause=check\.result/)

    expect(linesWith(h, /event=test\.override env=AUTO_COMPACT_TEST_CHECK_TIMEOUT_MS value=25/)).toHaveLength(1)
    expect(linesWith(h, /event=trigger\.check\.start .*timeoutMs=25/)).toHaveLength(1)
    expect(linesWith(h, /event=trigger\.check\.end .*result=no-answer reason=timeout/)).toHaveLength(1)
    // Backoff entered: retryTurns (3) turn ends remain.
    expect(linesWith(h, /event=trigger\.state from=checking to=idle cause=check\.result .*backoff=3/)).toHaveLength(1)

    // A further turn end below the hard threshold is held by the backoff: no countdown.
    await endMainTurn(h, 't2')
    expect(linesWith(h, /event=trigger\.countdown .*action=start/)).toHaveLength(0)

    // The compact command never ran.
    expect(h.commandCalls).toHaveLength(0)
  })

  test('FORCE_VERDICT=not-now overrides a SAFE verdict, backs off, runs no command, and forks without effort', async () => {
    const h = createHarness()
    h.env['AUTO_COMPACT_TEST_FORCE_VERDICT'] = 'not-now'
    h.forkImpl = async () => ({ isAnswered: true, text: 'SAFE', usage: ZERO_USAGE })
    h.register({ countdownSeconds: 0 })
    await startSession(h)

    await endMainTurn(h, 't1')
    await h.waitForLine(/event=trigger\.state .*cause=check\.result/)

    expect(linesWith(h, /event=test\.override env=AUTO_COMPACT_TEST_FORCE_VERDICT value=not-now/)).toHaveLength(1)
    expect(linesWith(h, /event=trigger\.check\.end .*result=not-now/)).toHaveLength(1)
    expect(linesWith(h, /event=trigger\.state from=checking to=idle cause=check\.result .*backoff=3/)).toHaveLength(1)
    // A SAFE verdict would have entered compacting and run the command; the override stopped it.
    expect(h.commandCalls).toHaveLength(0)

    // The safety-check fork carried no effort field.
    expect(h.forkCalls).toHaveLength(1)
    expect(h.forkCalls[0]?.req.effort).toBeUndefined()
    expect(h.forkCalls[0]?.req.prompt).toContain('safely be compacted')
  })
})

describe('Path 1: the deferred compact launch (S-1)', () => {
  test('at the hard threshold the command is never called inside turn.complete: it fires from the 1-second launch timer', async () => {
    const h = createHarness()
    h.usageTokens = 360_000
    h.register({ countdownSeconds: 0 })
    await startSession(h)

    // At or above hardThreshold with countdownSeconds 0, turn.complete goes straight
    // to compacting, but $.command.run is deferred to a timer: the host rejects it
    // while a turn-awaited hook is still pending (host-facts row 10).
    await endMainTurn(h, 't1')
    expect(h.commandCalls).toHaveLength(0)

    await h.advanceMs(COMPACT_LAUNCH_DELAY_MS)
    expect(h.commandCalls).toHaveLength(1)
    expect(h.commandCalls[0]?.command).toBe('compact')
  })

  test('the retry path after a failure also defers the command to the 1-second launch timer', async () => {
    const h = createHarness()
    h.usageTokens = 360_000
    h.register({ countdownSeconds: 0 })
    // The first command refuses: the failure arms the retry flag.
    h.commandBehavior = async () => {
      throw new Error('host refused')
    }
    await startSession(h)

    await endMainTurn(h, 't1')
    await h.advanceMs(COMPACT_LAUNCH_DELAY_MS)
    expect(h.commandCalls).toHaveLength(1)
    expect(linesWith(h, /event=trigger\.command .*result=refused failures=1/)).toHaveLength(1)

    // The retry: the next turn end goes straight to compacting (no countdown), and
    // the command is deferred again — not called inside turn.complete.
    await h.fire('turn.start', { text: 'again', turnId: 't2' })
    await endMainTurn(h, 't2')
    expect(h.commandCalls).toHaveLength(1)
    await h.advanceMs(COMPACT_LAUNCH_DELAY_MS)
    expect(h.commandCalls).toHaveLength(2)
  })

  test('a main turn.start during the 1-second launch window cancels the pending command without counting a failure', async () => {
    const h = createHarness()
    h.usageTokens = 360_000
    h.register({ countdownSeconds: 0 })
    await startSession(h)

    await endMainTurn(h, 't1')
    expect(h.commandCalls).toHaveLength(0)

    // A new main turn supersedes the pending launch: the command never runs, and the
    // aborted launch is logged as a state change, not a command result.
    await h.fire('turn.start', { text: 'next', turnId: 't2' })
    expect(linesWith(h, /event=trigger\.command /)).toHaveLength(0)
    expect(linesWith(h, /event=trigger\.state from=compacting to=idle cause=command\.finished/)).toHaveLength(1)

    await h.advanceMs(COMPACT_LAUNCH_DELAY_MS * 2)
    expect(h.commandCalls).toHaveLength(0)

    // Not stuck in compacting and no failure counted: a turn end above soft takes the
    // normal path (with countdownSeconds 0, straight to the safety check).
    h.usageTokens = 210_000
    await endMainTurn(h, 't3')
    expect(linesWith(h, /event=trigger\.check\.start/)).toHaveLength(1)
    expect(h.toasts).toHaveLength(0)
  })

  test('a pause toggle during the 1-second launch window cancels the pending command without counting a failure', async () => {
    const h = createHarness()
    h.usageTokens = 360_000
    h.register({ countdownSeconds: 0 })
    await startSession(h)

    await endMainTurn(h, 't1')
    expect(h.commandCalls).toHaveLength(0)

    const out = await h.fire('command.run', { command: PAUSE_COMMAND, args: '' })
    expect(out).toEqual({ isTextDisplayOnly: true, text: 'Auto-compact paused' })
    expect(linesWith(h, /event=trigger\.pause .*action=paused/)).toHaveLength(1)

    await h.advanceMs(COMPACT_LAUNCH_DELAY_MS * 2)
    expect(h.commandCalls).toHaveLength(0)
    expect(linesWith(h, /event=trigger\.command /)).toHaveLength(0)

    // Resume, and a turn end above soft takes the normal path again: the trigger is
    // idle and unpaused, with no failure counted.
    await h.fire('command.run', { command: PAUSE_COMMAND, args: '' })
    h.usageTokens = 210_000
    await endMainTurn(h, 't2')
    expect(linesWith(h, /event=trigger\.check\.start/)).toHaveLength(1)
    expect(h.toasts).toHaveLength(0)
  })
})

describe('session.end', () => {
  test('reason "clear" unpauses the trigger so a later turn end can start the countdown', async () => {
    const h = createHarness()
    h.register()
    await startSession(h)

    // Pause through the plugin's own command.
    const pauseOut = await h.fire('command.run', { command: PAUSE_COMMAND, args: '' })
    expect(pauseOut).toEqual({ isTextDisplayOnly: true, text: 'Auto-compact paused' })
    expect(linesWith(h, /event=trigger\.pause .*action=paused/)).toHaveLength(1)

    // While paused, a turn end above the soft threshold starts no countdown.
    await endMainTurn(h, 't1')
    expect(linesWith(h, /event=trigger\.countdown .*action=start/)).toHaveLength(0)

    // /clear ends the session: the reset is logged with the pause state it clears.
    await h.fire('session.end', { reason: 'clear', sessionId: 's1', resume: {} as never })
    expect(linesWith(h, /event=trigger\.reset .*reason=clear wasPaused=true/)).toHaveLength(1)

    // Now a turn end above the soft threshold starts the countdown again.
    await endMainTurn(h, 't2')
    expect(linesWith(h, /event=trigger\.countdown .*action=start/)).toHaveLength(1)
  })

  test('reason "resume" resets pause and state like clear (T-4)', async () => {
    const h = createHarness()
    h.register()
    await startSession(h)

    await h.fire('command.run', { command: PAUSE_COMMAND, args: '' })
    await h.fire('session.end', { reason: 'resume', sessionId: 's1', resume: {} as never })
    expect(linesWith(h, /event=trigger\.reset .*reason=resume wasPaused=true/)).toHaveLength(1)

    await endMainTurn(h, 't1')
    expect(linesWith(h, /event=trigger\.countdown .*action=start/)).toHaveLength(1)
  })

  test('reason "unload" cancels timers and clears any active banner atom (T-4, M-5)', async () => {
    const h = createHarness()
    h.register({ countdownSeconds: 20 })
    await startSession(h)

    await endMainTurn(h, 't1')
    expect(typeof atomStore.get('auto-compact:banner')).toBe('string')

    await h.fire('session.end', { reason: 'unload', sessionId: 's1', resume: {} as never })
    expect(atomStore.get('auto-compact:banner')).toBeNull()
    expect(linesWith(h, /event=trigger\.reset .*reason=unload/)).toHaveLength(1)
    expect(h.pendingTimers()).toHaveLength(0)
  })

  test('session.start clears a stale banner atom left across hot reload (M-5)', async () => {
    const h = createHarness()
    h.register()
    atomStore.set('auto-compact:banner', 'stale countdown banner from prior load')
    await startSession(h)
    expect(atomStore.get('auto-compact:banner')).toBeNull()
  })
})

describe('Path 1: own-compaction outcomes, Escape (I-2), failures and loop guard (T-1, T-4)', () => {
  test('countdown -> SAFE -> 1s launch -> own compaction logs result=ran and arms the loop guard', async () => {
    const h = createHarness()
    h.forkImpl = smartFork
    h.register({ countdownSeconds: 5, softThreshold: 200_000, hardThreshold: 350_000, loopGuardTokens: 50_000 })
    h.commandBehavior = async () => {
      await h.fireCompact({
        trigger: 'manual',
        messages: [
          { role: 'user', text: 'do work', toolUses: [] },
          { role: 'assistant', text: 'done', toolUses: [] },
        ],
      })
      return { exitCode: 0, text: 'Compacted.' }
    }
    await startSession(h)

    await endMainTurn(h, 't1')
    await h.advanceMs(5_000)
    await h.advanceMs(COMPACT_LAUNCH_DELAY_MS)
    await h.waitForLine(/event=trigger\.command .*result=ran failures=0/)
    expect(h.commandCalls).toHaveLength(1)

    // Loop guard is armed: next turn end above soft only sets the baseline (no countdown).
    h.usageTokens = 210_000
    await endMainTurn(h, 't2')
    expect(linesWith(h, /event=trigger\.loop_guard action=baseline/)).toHaveLength(1)
    expect(linesWith(h, /event=trigger\.countdown .*action=start/)).toHaveLength(1)
  })

  test('Escape on own compaction is a plain cancel: result=aborted, 0 failures, normal countdown next turn, no self-pause after 3 (I-2)', async () => {
    const h = createHarness()
    h.forkImpl = async (req) => {
      if (req.prompt.includes('safely be compacted')) {
        return { isAnswered: true, text: 'SAFE', usage: ZERO_USAGE }
      }
      return { isAnswered: false, reason: 'aborted', usage: ZERO_USAGE }
    }
    h.register({ countdownSeconds: 5, softThreshold: 200_000, hardThreshold: 350_000 })
    h.commandBehavior = async () => {
      const out = await h.fireCompact({
        trigger: 'manual',
        messages: [
          { role: 'user', text: 'u', toolUses: [] },
          { role: 'assistant', text: 'a', toolUses: [] },
        ],
      })
      expect(out).toEqual({ skip: 'aborted' })
      return { exitCode: 0, text: 'Compaction skipped: aborted' }
    }
    await startSession(h)

    for (let i = 1; i <= 3; i++) {
      await endMainTurn(h, `t${i}`)
      // Every turn end must start a normal countdown (never skip countdown to retry).
      expect(linesWith(h, /event=trigger\.countdown .*action=start/)).toHaveLength(i)
      await h.advanceMs(5_000)
      await h.advanceMs(COMPACT_LAUNCH_DELAY_MS)
      await h.waitFor(
        () => linesWith(h, /event=trigger\.command .*result=aborted failures=0/).length === i,
        `aborted command #${i}`,
      )
    }

    // Even after 3 Escapes, never self-paused and no failure toast.
    expect(h.toasts).toHaveLength(0)
    expect(textsOf(await h.fire('ui.render', { component: 'AbovePrompt', props: { hasSurvey: false } }))).toEqual([])
    await endMainTurn(h, 't4')
    expect(linesWith(h, /event=trigger\.countdown .*action=start/)).toHaveLength(4)
  })

  test('refused and no-compaction runs count failures and self-pause on the 3rd with toast and band line (T-1, T-4)', async () => {
    const h = createHarness()
    h.usageTokens = 360_000
    h.register({ countdownSeconds: 0 })
    let attempt = 0
    h.commandBehavior = async () => {
      attempt += 1
      if (attempt === 1) throw new Error('busy')
      if (attempt === 2) return { exitCode: 1, text: 'refused' }
      // 3rd resolves exitCode 0 without invoking session.compact -> no-compaction
      return { exitCode: 0, text: 'nothing happened' }
    }
    await startSession(h)

    await endMainTurn(h, 't1')
    await h.advanceMs(COMPACT_LAUNCH_DELAY_MS)
    await h.waitForLine(/event=trigger\.command .*result=refused failures=1/)

    await endMainTurn(h, 't2')
    await h.advanceMs(COMPACT_LAUNCH_DELAY_MS)
    await h.waitForLine(/event=trigger\.command .*result=refused failures=2/)

    await endMainTurn(h, 't3')
    await h.advanceMs(COMPACT_LAUNCH_DELAY_MS)
    await h.waitForLine(/event=trigger\.command .*result=no-compaction failures=3/)

    expect(h.toasts).toContain('auto-compact: paused after 3 compaction failures (/auto-compact:pause to resume)')
    const band = textsOf(await h.fire('ui.render', { component: 'AbovePrompt', props: { hasSurvey: false } }))
    expect(band.some((t) => t.includes('paused after 3 compaction failures'))).toBe(true)

    // Resuming clears the pause and returns the resume reply.
    const resumeOut = await h.fire('command.run', { command: PAUSE_COMMAND, args: '' })
    expect(resumeOut).toEqual({ isTextDisplayOnly: true, text: 'Auto-compact resumed' })
    expect(textsOf(await h.fire('ui.render', { component: 'AbovePrompt', props: { hasSurvey: false } }))).toEqual([])
  })
})

describe('session.compact: file persistence failure modes and missing scratchpadDir (T-3, M-6, M-7)', () => {
  test('rotation failure aborts overwriting handoff.md, toasts, and marks handoff unsaved in the message (M-6)', async () => {
    const h = createHarness()
    h.register()
    await startSession(h)
    h.files.set(`${HANDOFF_DIR}/handoff.md`, 'PREVIOUS-HANDOFF-SENTINEL')
    h.fsFail.rename = () => true

    const out = await h.fireCompact({
      trigger: 'manual',
      messages: [
        { role: 'user', text: 'u', toolUses: [] },
        { role: 'assistant', text: 'a', toolUses: [] },
      ],
    })
    expect(out.messages).toHaveLength(1)
    expect(h.files.get(`${HANDOFF_DIR}/handoff.md`)).toBe('PREVIOUS-HANDOFF-SENTINEL')
    expect(linesWith(h, /event=compact\.files .*rotation=error handoff=skipped/)).toHaveLength(1)
    expect(h.toasts.some((t) => t.includes('saving files failed'))).toBe(true)
    expect(out.messages?.[0]?.text).toContain('NOT updated')
    expect(out.messages?.[0]?.text).not.toContain(`## Handoff (also on disk at ${HANDOFF_DIR}/handoff.md)`)
  })

  test('handoff write failure still returns the handoff message and notes write failed (M-6)', async () => {
    const h = createHarness()
    h.register()
    await startSession(h)
    h.fsFail.write = (p) => p.endsWith('/handoff.md')

    const out = await h.fireCompact({
      trigger: 'manual',
      messages: [
        { role: 'user', text: 'u', toolUses: [] },
        { role: 'assistant', text: 'a', toolUses: [] },
      ],
    })
    expect(out.messages).toHaveLength(1)
    expect(linesWith(h, /event=compact\.files .*handoff=error/)).toHaveLength(1)
    expect(h.toasts.some((t) => t.includes('saving files failed'))).toBe(true)
    expect(out.messages?.[0]?.text).toContain('not saved to disk')
  })

  test('unreadable existing session-rules.md is not overwritten even when Part 2 is usable (M-7)', async () => {
    const h = createHarness()
    h.register()
    await startSession(h)
    h.files.set(`${HANDOFF_DIR}/session-rules.md`, 'ORIGINAL-RULES-DO-NOT-CLOBBER')
    h.fsFail.read = (p) => p.endsWith('/session-rules.md')

    const out = await h.fireCompact({
      trigger: 'manual',
      messages: [
        { role: 'user', text: 'u', toolUses: [] },
        { role: 'assistant', text: 'a', toolUses: [] },
      ],
    })
    expect(out.messages).toHaveLength(1)
    expect(h.files.get(`${HANDOFF_DIR}/session-rules.md`)).toBe('ORIGINAL-RULES-DO-NOT-CLOBBER')
    expect(linesWith(h, /event=compact\.files .*rules=error/)).toHaveLength(1)
    expect(h.toasts.some((t) => t.includes('saving files failed'))).toBe(true)
    expect(out.messages?.[0]?.text).toContain('on-disk file was not updated')
  })

  test('missing scratchpadDir skips file saves cleanly with no error toast (T-3)', async () => {
    const h = createHarness()
    h.sessionInfo = { transcriptPath: '/tmp/t/transcript.jsonl' }
    h.register()
    await startSession(h)

    const out = await h.fireCompact({
      trigger: 'manual',
      messages: [
        { role: 'user', text: 'u', toolUses: [] },
        { role: 'assistant', text: 'a', toolUses: [] },
      ],
    })
    expect(out.messages).toHaveLength(1)
    expect(linesWith(h, /event=compact\.files .*rotation=skipped handoff=skipped rules=skipped/)).toHaveLength(1)
    expect(h.toasts).toHaveLength(0)
    expect(out.messages?.[0]?.text).toContain('No handoff folder is available')
  })
})

describe('Path 1 and Path 2 adapter interactions (T-5, T-6, M-2, M-4, S-3)', () => {
  test('main turn.start during checking aborts the real AbortSignal passed to $.model.fork (T-5)', async () => {
    const h = createHarness()
    let seenSignal: AbortSignal | undefined
    h.forkImpl = (_req, opts) => {
      seenSignal = opts?.signal
      return new Promise((resolve) => {
        opts?.signal?.addEventListener('abort', () => {
          resolve({ isAnswered: false, reason: 'aborted', usage: ZERO_USAGE })
        })
      })
    }
    h.register({ countdownSeconds: 5 })
    await startSession(h)

    await endMainTurn(h, 't1')
    await h.advanceMs(5_000)
    expect(seenSignal).toBeDefined()
    expect(seenSignal?.aborted).toBe(false)

    await h.fire('turn.start', { text: 'new prompt', turnId: 't2' })
    expect(seenSignal?.aborted).toBe(true)
    expect(linesWith(h, /event=trigger\.state from=checking to=idle cause=turn\.start/)).toHaveLength(1)
  })

  test('a manual /compact during an active countdown cancels the countdown and arms the loop guard (T-6)', async () => {
    const h = createHarness()
    h.register({ countdownSeconds: 20, loopGuardTokens: 50_000 })
    await startSession(h)

    await endMainTurn(h, 't1')
    expect(linesWith(h, /event=trigger\.countdown .*action=start/)).toHaveLength(1)

    await h.fireCompact({
      trigger: 'manual',
      messages: [
        { role: 'user', text: 'u', toolUses: [] },
        { role: 'assistant', text: 'a', toolUses: [] },
      ],
    })
    expect(linesWith(h, /event=trigger\.countdown .*action=cancel/)).toHaveLength(1)
    expect(linesWith(h, /event=trigger\.state from=countdown to=idle cause=compact\.completed/)).toHaveLength(1)

    // Advancing past the old countdown does nothing; next turn end sets loop-guard baseline.
    await h.advanceMs(25_000)
    expect(h.commandCalls).toHaveLength(0)
    await endMainTurn(h, 't2')
    expect(linesWith(h, /event=trigger\.loop_guard action=baseline/)).toHaveLength(1)
  })

  test('no-surface pass-through during own compaction notifies Path 1 on compaction, not on skip (M-2)', async () => {
    const h = createHarness()
    h.forkImpl = smartFork
    h.surfaces = ['desktop-1']
    h.usageTokens = 360_000
    h.register({ countdownSeconds: 0 })
    await h.fire('session.start', { isInteractive: false, surface: 'desktop', cwd: '/repo' })

    // Surface detaches right before $.command.run triggers session.compact.
    h.commandBehavior = async () => {
      h.surfaces = []
      await h.fireCompact({ trigger: 'manual', messages: [] })
      return { exitCode: 0, text: 'Compacted.' }
    }
    await endMainTurn(h, 't1')
    await h.advanceMs(COMPACT_LAUNCH_DELAY_MS)
    await h.waitForLine(/event=trigger\.command .*result=ran failures=0/)
    expect(linesWith(h, /event=compact\.entry .*path=no-surface-passthrough/)).toHaveLength(1)

    // When next(e) returns { skip }, no-surface pass-through must NOT notify Path 1.
    const h2 = createHarness()
    h2.surfaces = ['desktop-1']
    h2.usageTokens = 360_000
    h2.nextResult = { skip: 'blocked' }
    h2.register({ countdownSeconds: 0 })
    await h2.fire('session.start', { isInteractive: false, surface: 'desktop', cwd: '/repo' })
    h2.commandBehavior = async () => {
      h2.surfaces = []
      await h2.fireCompact({ trigger: 'manual', messages: [] })
      return { exitCode: 0, text: 'Skipped.' }
    }
    await endMainTurn(h2, 't1')
    await h2.advanceMs(COMPACT_LAUNCH_DELAY_MS)
    await h2.waitForLine(/event=trigger\.command .*result=no-compaction failures=1/)
  })

  test('external abort during an active countdown restores the countdown banner instead of clearing it (M-4)', async () => {
    const h = createHarness()
    h.forkImpl = async () => ({ isAnswered: false, reason: 'aborted', usage: ZERO_USAGE })
    h.register({ countdownSeconds: 20 })
    await startSession(h)

    await endMainTurn(h, 't1')
    const countdownText = atomStore.get('auto-compact:banner')
    expect(typeof countdownText).toBe('string')
    expect(String(countdownText)).toContain('compacting in 20s')

    const out = await h.fireCompact({
      trigger: 'manual',
      messages: [
        { role: 'user', text: 'u', toolUses: [] },
        { role: 'assistant', text: 'a', toolUses: [] },
      ],
    })
    expect(out).toEqual({ skip: 'aborted' })
    expect(atomStore.get('auto-compact:banner')).toBe(countdownText)
  })

  test('back-to-back manual /compact calls both fork, while a second auto compaction in one turn hits mid-turn-loop-guard (S-3)', async () => {
    const h = createHarness()
    h.register()
    await startSession(h)

    const m1 = await h.fireCompact({
      trigger: 'manual',
      messages: [
        { role: 'user', text: 'u1', toolUses: [] },
        { role: 'assistant', text: 'a1', toolUses: [] },
      ],
    })
    const m2 = await h.fireCompact({
      trigger: 'manual',
      instructions: 'focus on tests',
      messages: [
        { role: 'user', text: 'u2', toolUses: [] },
        { role: 'assistant', text: 'a2', toolUses: [] },
      ],
    })
    expect(m1.messages).toHaveLength(1)
    expect(m2.messages).toHaveLength(1)
    expect(linesWith(h, /path=loop-guard-fallback/)).toHaveLength(0)

    // Two engine auto compactions with no turn boundary between: 1st forks, 2nd falls back.
    const a1 = await h.fireCompact({
      trigger: 'auto',
      messages: [
        { role: 'user', text: 'u3', toolUses: [] },
        { role: 'assistant', text: 'a3', toolUses: [] },
      ],
    })
    expect(a1.messages).toHaveLength(1)
    expect(linesWith(h, /path=loop-guard-fallback/)).toHaveLength(0)

    h.nextResult = { messages: [{ role: 'user', text: 'built-in summary', toolUses: [] }] }
    const a2 = await h.fireCompact({
      trigger: 'auto',
      messages: [
        { role: 'user', text: 'u4', toolUses: [] },
        { role: 'assistant', text: 'a4', toolUses: [] },
      ],
    })
    expect(a2.messages).toHaveLength(2)
    expect(linesWith(h, /path=loop-guard-fallback/)).toHaveLength(1)
  })
})

describe('/auto-compact:thresholds', () => {
  test('answers with display-only text and starts no model turn, no fork and no compaction', async () => {
    const h = createHarness()
    h.usageTokens = 142_310
    h.register({ softThreshold: 190_000, hardThreshold: 300_000 })
    await startSession(h)

    const out = (await h.fire('command.run', { command: THRESHOLDS_COMMAND, args: '' })) as {
      isTextDisplayOnly: boolean
      text: string
    }
    expect(out.isTextDisplayOnly).toBe(true)
    expect(out.text).toContain('Context 142,310 tokens; trigger idle')
    expect(out.text).toContain('Soft threshold: 190,000 tokens (default is 200,000) — 47,690 to go')
    expect(out.text).toContain('Hard threshold: 300,000 tokens (default is 350,000) — 157,690 to go')
    expect(out.text).toContain('Countdown: 20 s (default)')
    expect(out.text).toContain('/config')
    // The host's next() was not called, so the command never reaches the model.
    expect(h.nextCalls.filter((c) => c.pattern === 'command.run')).toHaveLength(0)
    expect(h.forkCalls).toHaveLength(0)
    expect(h.commandCalls).toHaveLength(0)
  })

  test('shows the sample output for a documented config (for the report)', async () => {
    const h = createHarness()
    h.usageTokens = 142_310
    h.register({ softThreshold: 190_000, hardThreshold: 300_000 })
    await startSession(h)
    const out = (await h.fire('command.run', { command: THRESHOLDS_COMMAND, args: '' })) as { text: string }
    expect(out.text.split('\n')).toEqual([
      'Context 142,310 tokens; trigger idle.',
      'Soft threshold: 190,000 tokens (default is 200,000) — 47,690 to go',
      'Hard threshold: 300,000 tokens (default is 350,000) — 157,690 to go',
      'Countdown: 20 s (default)',
      'Loop guard: 50,000 tokens (default)',
      'Retry after a not-now: 3 turn ends (default) or 5 minutes (default)',
      'To change a value, run /config and search for "auto-compact". A change reloads the plugin in every open session: it resumes a paused auto-compact and clears the loop guard, any not-now wait and a running countdown.',
    ])
  })

  test('reports the live trigger state: paused after the pause command', async () => {
    const h = createHarness()
    h.register()
    await startSession(h)
    await h.fire('command.run', { command: PAUSE_COMMAND, args: '' })
    const out = (await h.fire('command.run', { command: THRESHOLDS_COMMAND, args: '' })) as { text: string }
    expect(out.text).toContain('trigger paused (/auto-compact:pause to resume)')
  })

  test('says the size is unknown when usage cannot be read', async () => {
    const h = createHarness()
    h.usageTokens = Number.NaN
    h.register()
    await startSession(h)
    const out = (await h.fire('command.run', { command: THRESHOLDS_COMMAND, args: '' })) as { text: string }
    expect(out.text).toContain('Context size unknown')
    expect(out.text).not.toContain('to go')
    expect(out.text).not.toContain('passed')
  })

  test('with no screen attached it passes through to the host untouched', async () => {
    const h = createHarness()
    h.register()
    await h.fire('session.start', { isInteractive: false, surface: null, cwd: '/repo' })
    const e = { command: THRESHOLDS_COMMAND, args: '' }
    await h.fire('command.run', e)
    expect(h.nextCalls.filter((c) => c.pattern === 'command.run')).toEqual([{ pattern: 'command.run', e }])
  })
})

describe('notice after a compaction the plugin started', () => {
  const NOTICE = 'auto-compact: compacted at 360k tokens; handoff saved (/auto-compact:thresholds for settings)'
  const noticeAtomValue = (): unknown => atomStore.get('auto-compact:notice')
  const bandTexts = async (h: Harness): Promise<string[]> =>
    textsOf(await h.fire('ui.render', { component: 'AbovePrompt', props: { hasSurvey: false } }))
  const ownCompaction = (h: Harness, trigger: CompactInput['trigger'] = 'manual'): void => {
    h.commandBehavior = async () => {
      await h.fireCompact({ trigger, messages: TURN_END_MESSAGES })
      return { exitCode: 0, text: 'Compacted.' }
    }
  }
  // Drives the plugin's own trigger: a turn end above the hard threshold, then the launch timer.
  const runTrigger = async (h: Harness, resultRe: RegExp): Promise<void> => {
    await endMainTurn(h, 't1')
    await h.advanceMs(COMPACT_LAUNCH_DELAY_MS)
    await h.waitForLine(resultRe)
    await h.flush()
  }
  const setup = async (): Promise<Harness> => {
    const h = createHarness()
    h.usageTokens = 360_000
    h.register({ countdownSeconds: 0 })
    await startSession(h)
    return h
  }

  test('shown in the band after the handoff stood, and not before', async () => {
    const h = await setup()
    ownCompaction(h)
    expect(await bandTexts(h)).toEqual([])
    await runTrigger(h, /event=trigger\.command .*result=ran/)
    expect(noticeAtomValue()).toBe(NOTICE)
    expect(await bandTexts(h)).toEqual([NOTICE])
    expect(h.toasts).toHaveLength(0)
  })

  test('is already set when the handoff is returned, before the compact command resolves', async () => {
    const h = await setup()
    let seenInsideCommand: unknown = 'unset'
    h.commandBehavior = async () => {
      await h.fireCompact({ trigger: 'manual', messages: TURN_END_MESSAGES })
      seenInsideCommand = noticeAtomValue()
      return { exitCode: 0, text: 'Compacted.' }
    }
    await runTrigger(h, /event=trigger\.command .*result=ran/)
    expect(seenInsideCommand).toBe(NOTICE)
  })

  test('a typed /compact clears the notice of an earlier plugin compaction', async () => {
    const h = await setup()
    ownCompaction(h)
    await runTrigger(h, /event=trigger\.command .*result=ran/)
    expect(noticeAtomValue()).toBe(NOTICE)
    await h.fireCompact({ trigger: 'manual', messages: TURN_END_MESSAGES })
    expect(noticeAtomValue()).toBeNull()
    expect(await bandTexts(h)).toEqual([])
  })

  test('a typed /compact that falls back also clears it; a subagent compaction leaves it', async () => {
    const h = await setup()
    ownCompaction(h)
    await runTrigger(h, /event=trigger\.command .*result=ran/)
    await h.fireCompact({ trigger: 'auto', agentId: 'agent-1', messages: TURN_END_MESSAGES })
    expect(noticeAtomValue()).toBe(NOTICE)
    h.forkImpl = async () => ({ isAnswered: false, reason: 'empty-reply', usage: ZERO_USAGE })
    await h.fireCompact({ trigger: 'manual', messages: TURN_END_MESSAGES })
    expect(noticeAtomValue()).toBeNull()
  })

  test('a main-agent turn start clears a notice written before a reload (atom set, fresh module state)', async () => {
    const h = createHarness()
    h.register()
    atomStore.set('auto-compact:notice', NOTICE)
    await h.fire('turn.start', { text: 'next', turnId: 't1' })
    expect(noticeAtomValue()).toBeNull()
  })

  test('the token figure is the size the trigger decided on, rounded like the countdown banner', async () => {
    const h = createHarness()
    h.usageTokens = 312_600
    h.register({ countdownSeconds: 0, hardThreshold: 300_000 })
    await startSession(h)
    h.commandBehavior = async () => {
      // The context shrinks before the handoff is written; the notice must not read live usage.
      h.usageTokens = 40_000
      await h.fireCompact({ trigger: 'manual', messages: TURN_END_MESSAGES })
      return { exitCode: 0, text: 'Compacted.' }
    }
    await runTrigger(h, /event=trigger\.command .*result=ran/)
    // The notice still names the size that triggered the compaction.
    expect(noticeAtomValue()).toBe(
      'auto-compact: compacted at 313k tokens; handoff saved (/auto-compact:thresholds for settings)',
    )
  })

  test('says so when the handoff stood but the file was not saved', async () => {
    const h = await setup()
    h.fsFail.write = () => true
    ownCompaction(h)
    await runTrigger(h, /event=trigger\.command .*result=ran/)
    expect(noticeAtomValue()).toBe(
      'auto-compact: compacted at 360k tokens; handoff in the new context only, not saved to a file (/auto-compact:thresholds for settings)',
    )
  })

  test('a typed /compact and the engine auto-compaction show nothing', async () => {
    const h = await setup()
    await h.fireCompact({ trigger: 'manual', messages: TURN_END_MESSAGES })
    await h.fireCompact({ trigger: 'auto', messages: TURN_END_MESSAGES })
    await h.flush()
    expect(noticeAtomValue() ?? null).toBeNull()
    expect(await bandTexts(h)).toEqual([])
  })

  test('a fallback to the built-in summary shows no notice (its own toast covers it)', async () => {
    const h = await setup()
    h.forkImpl = async () => ({ isAnswered: false, reason: 'empty-reply', usage: ZERO_USAGE })
    ownCompaction(h)
    await runTrigger(h, /event=trigger\.command .*result=ran/)
    expect(h.toasts).toEqual(['auto-compact: handoff failed (empty-reply); used built-in compaction'])
    expect(noticeAtomValue() ?? null).toBeNull()
    expect(await bandTexts(h)).toEqual([])
  })

  test('a no-screen pass-through while the plugin runs its own compaction shows no notice', async () => {
    const h = createHarness()
    h.surfaces = ['desktop-1']
    h.usageTokens = 360_000
    h.register({ countdownSeconds: 0 })
    await h.fire('session.start', { isInteractive: false, surface: 'desktop', cwd: '/repo' })
    h.commandBehavior = async () => {
      h.surfaces = []
      await h.fireCompact({ trigger: 'manual', messages: [] })
      return { exitCode: 0, text: 'Compacted.' }
    }
    await runTrigger(h, /event=trigger\.command .*result=ran/)
    expect(noticeAtomValue() ?? null).toBeNull()
  })

  test('a refused command shows no notice', async () => {
    const h = await setup()
    h.commandBehavior = async () => ({ exitCode: 1, text: 'refused' })
    await runTrigger(h, /event=trigger\.command .*result=refused/)
    expect(noticeAtomValue() ?? null).toBeNull()
  })

  test('a command that compacts nothing shows no notice', async () => {
    const h = await setup()
    h.commandBehavior = async () => ({ exitCode: 0, text: 'nothing happened' })
    await runTrigger(h, /event=trigger\.command .*result=no-compaction/)
    expect(noticeAtomValue() ?? null).toBeNull()
  })

  test('an Escape abort shows no notice', async () => {
    const h = await setup()
    h.forkImpl = async () => ({ isAnswered: false, reason: 'aborted', usage: ZERO_USAGE })
    h.commandBehavior = async () => {
      await h.fireCompact({ trigger: 'manual', messages: TURN_END_MESSAGES })
      return { exitCode: 0, text: 'cancelled' }
    }
    await runTrigger(h, /event=trigger\.command .*result=aborted/)
    expect(noticeAtomValue() ?? null).toBeNull()
  })

  test('cleared at the next main-agent turn start; a subagent turn start leaves it', async () => {
    const h = await setup()
    ownCompaction(h)
    await runTrigger(h, /event=trigger\.command .*result=ran/)
    expect(noticeAtomValue()).toBe(NOTICE)

    await h.fire('turn.start', { text: 'sub', turnId: 'x1', agentId: 'agent-1' })
    expect(noticeAtomValue()).toBe(NOTICE)

    await h.fire('turn.start', { text: 'next', turnId: 't2' })
    expect(noticeAtomValue()).toBeNull()
    expect(await bandTexts(h)).toEqual([])
  })

  for (const reason of ['clear', 'resume', 'unload'] as const) {
    test(`cleared when the session ends with reason "${reason}"`, async () => {
      const h = await setup()
      ownCompaction(h)
      await runTrigger(h, /event=trigger\.command .*result=ran/)
      expect(noticeAtomValue()).toBe(NOTICE)
      await h.fire('session.end', { reason, sessionId: 's1', resume: {} as never })
      expect(noticeAtomValue()).toBeNull()
    })
  }

  test('a fresh load clears a notice left in the store by the previous load', async () => {
    const h = createHarness()
    h.register()
    atomStore.set('auto-compact:notice', 'stale notice')
    await startSession(h)
    expect(noticeAtomValue()).toBeNull()
  })

  test('the notice sits below the paused line in the band', async () => {
    const h = await setup()
    ownCompaction(h)
    await runTrigger(h, /event=trigger\.command .*result=ran/)
    await h.fire('command.run', { command: PAUSE_COMMAND, args: '' })
    expect(await bandTexts(h)).toEqual(['auto-compact: paused (/auto-compact:pause to resume)', NOTICE])
  })
})
