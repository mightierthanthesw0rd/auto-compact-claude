// Commit 4c: host-adapter tests for hooks/register.ts (the v1.0.0 redesign).
//
// `hooks/register.ts` imports `{ atom, read, update }` from 'claude-code', a host-provided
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

const { register, PLUGIN_VERSION, PAUSE_COMMAND } = await import('../hooks/register')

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
  debugLines: string[]
  toasts: string[]
  nextCalls: NextCall[]
  nextResult: unknown
  nextError: Error | null
  surfaces: string[]
  usageTokens: number
  sessionInfo: { transcriptPath: string; scratchpadDir?: string } | null
  files: Map<string, string>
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
    debugLines: [],
    toasts: [],
    nextCalls: [],
    nextResult: { messages: [] },
    nextError: null,
    surfaces: [],
    usageTokens: 210_000,
    sessionInfo: { transcriptPath: '/tmp/t/transcript.jsonl', scratchpadDir: SCRATCH },
    files: new Map<string, string>(),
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
        const v = h.files.get(p)
        if (v === undefined) throw new Error(`ENOENT: ${p}`)
        return v
      },
      write: async (p: string, content: string): Promise<void> => {
        h.files.set(p, content)
      },
      rename: async (from: string, to: string): Promise<void> => {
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
        return { exitCode: 0, text: 'Compacted.' }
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
    const entry = captured.find((c) => c.pattern === pattern)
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
    expect(h.toasts).toHaveLength(0)
    expect(
      linesWith(
        h,
        /event=compact\.return .*kind=fallback messages=0 reason=nothing-to-fork nextResult=rejected pointerAdded=false/,
      ),
    ).toHaveLength(1)
    expect(linesWith(h, /event=trigger\.loop_guard/)).toHaveLength(0)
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

describe('session.end', () => {
  test('reason "clear" unpauses the trigger so a later turn end can start the countdown', async () => {
    const h = createHarness()
    h.register()
    await startSession(h)

    // Pause through the plugin's own command.
    const pauseOut = await h.fire('command.run', { command: PAUSE_COMMAND, args: '' })
    expect(pauseOut).toEqual({ isTextDisplayOnly: true, text: '' })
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
})