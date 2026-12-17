import { test, expect, mock } from 'claude-code/testing'
import type { Engine, Mounted, MockClock } from 'claude-code/testing'
import type { FsStat, On, PromptSubmitInput, RenderSurface, SessionCompactResult } from 'claude-code'
import { buildWake, describeDelivery, WAKE_TAG } from '../hooks/lib/ask'
import { PLUGIN_VERSION } from '../hooks/lib/constants'

// Adapter tests (design item 23) against the kit's stand-in host. Expected values come from
// ref 2.5 (with 1.x and Appendix B for exact texts) for the original behavior, and from design
// items 9-11 for the extended hold and the debug lines; each test names its source.
// Every host call the plugin makes is answered here: the kit's bottom hook throws otherwise.

const T0 = 1_000_000
const TOKENS = 250_000 // above the default soft threshold (200000), below hard (350000): a normal run
const COUNTDOWN_MS = 20_000 // the default countdownSeconds (20)
const PATH = '/t/auto-compact/handoff.md'
const READY = `HANDOFF-READY: ${PATH} (12 lines)`
const HOLD_REASON = 'held by auto-compact until the compaction finishes' // ref B.7
const HOST_PREFIX = 'The auto-compact plugin sent a message:\n' // ref 1.10
const LONG = 'x'.repeat(50) + 'abcdefghij' + 'TAIL-NOT-SHOWN' // 74 characters; its first 60 end at 'j'
const SUMMARY = [{ role: 'user' as const, text: 'summary', toolUses: [] }]

type Stat = FsStat | Error | Promise<FsStat>
type Compact = SessionCompactResult | Error | Promise<SessionCompactResult>
type Submit = { drop: string } | Error

type Opts = {
  debugThrows?: boolean
  stat?: Stat[] // answered in order; the last repeats. Default: a file written at the moment of the stat
  compact?: Compact[]
  replay?: Submit // how the stand-in answers a replay (asUser) submit
  wake?: (Submit | 'ok')[] // how the stand-in answers each wake in turn (entry 22); the last repeats; default ok
  filled?: boolean[]
  surfaces?: RenderSurface[] | Error // what $.session.surfaces() answers; default none (a plain -p or SDK run)
  compactCommand?: Error | 'nothing' // how the stand-in's /compact goes; default: it compacts
  engine?: Engine // the test's engine: the stand-in's /compact raises session.compact through it
}

type Host = {
  clock: MockClock
  tokens: number // what $.session.usage() answers as the context's token count; TOKENS unless a test sets it
  trace: string[] // everything the plugin did, in order; debug lines as `debug:<line>`
  debugTries: number
  submits: PromptSubmitInput[]
  compacts: (string | undefined)[]
  fills: { text: string; mode: string }[]
  box: { text: string } // the prompt box the stand-in reads and fills
  debug: () => string[]
  toasts: () => string[]
  plain: () => string[] // the trace less debug lines
}

const file = (size: number, mtimeMs: number): FsStat => ({ kind: 'file', size, mtimeMs, isLink: false })
const nth = <T>(xs: T[], i: number): T => xs[Math.min(i, xs.length - 1)] as T

function host(on: On, o: Opts = {}): Host {
  const trace: string[] = []
  const h: Host = {
    clock: mock.clock(on, { now: T0 }),
    tokens: TOKENS,
    trace,
    debugTries: 0,
    submits: [],
    compacts: [],
    fills: [],
    box: { text: '' },
    debug: () => trace.filter(x => x.startsWith('debug:')).map(x => x.slice(6)),
    toasts: () => trace.filter(x => x.startsWith('toast:')).map(x => x.slice(6)),
    plain: () => trace.filter(x => !x.startsWith('debug:')),
  }
  let stats = 0, compacts = 0, wakeSends = 0
  on('ui.log', (_$, e) => {
    if (e.to === 'debug') {
      h.debugTries++
      if (o.debugThrows) throw new Error('debug sink down')
      trace.push(`debug:${e.text}`)
    } else trace.push(`log:${e.text}`)
    return { value: undefined }
  })
  on('ui.toast', (_$, e) => {
    trace.push(`toast:${e.text}`)
    return { value: undefined }
  })
  on('state.set', (_$, e, next) => {
    if (e.key === 'banner') trace.push(`banner:${String(e.value)}`)
    return next(e)
  })
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_$, e) => ({ text: e.answer }))
  on('session.end', (_$, e) => ({ sessionId: e.sessionId }))
  on('command.run', async (_$, e) => {
    if (e.command !== 'compact') return { text: 'passed to the host' }
    // The stand-in's /compact: what Claude Code does, a compaction with the typed text as its instructions.
    trace.push('command:compact')
    if (o.compactCommand instanceof Error) throw o.compactCommand
    if (o.compactCommand === 'nothing') return { text: 'Not enough messages to compact.' }
    if (o.engine === undefined) throw new Error('stand-in /compact needs opts.engine')
    await o.engine.session.compact({ trigger: 'manual', instructions: e.args, messages: SUMMARY })
    return { text: 'Compacted' }
  })
  on('session.surfaces', () => {
    trace.push('surfaces')
    if (o.surfaces instanceof Error) throw o.surfaces
    return { value: o.surfaces ?? [] }
  })
  on('session.usage', () => ({ value: { startedAt: 0, context: { tokens: h.tokens, window: 1_000_000 }, rateLimits: [] } }))
  on('fs.stat', async (_$, e) => {
    trace.push(`stat:${e.path}`)
    const a = await nth(o.stat ?? [file(5852, h.clock.now())], stats++)
    if (a instanceof Error) throw a
    return { value: a }
  })
  on('session.compact', async (_$, e) => {
    trace.push('compact')
    h.compacts.push(e.instructions)
    const a = await nth(o.compact ?? [{ messages: SUMMARY, tokensBefore: TOKENS, tokensAfter: 20_000 }], compacts++)
    if (a instanceof Error) throw a
    return a
  })
  on('prompt.submit', (_$, e) => {
    h.submits.push(e)
    // This plugin's own submits: the replay (asUser), the wake (its tag) or the ask. Another plugin's is `plugin:<name>`.
    const own = e.origin.kind === 'plugin' && e.origin.name === 'auto-compact'
    const kind = !own
      ? e.origin.kind === 'plugin' ? `plugin:${e.origin.name}` : e.origin.kind
      : 'asUser' in e.origin && e.origin.asUser ? 'user' : e.text.startsWith(WAKE_TAG) ? 'wake' : 'ask'
    trace.push(kind === 'ask' || kind === 'wake' ? `submit:${kind}` : `submit:${kind}:${e.text}`)
    if (kind === 'user' && o.replay !== undefined) {
      if (o.replay instanceof Error) throw o.replay
      return o.replay
    }
    if (kind === 'wake' && o.wake !== undefined) {
      const a = nth(o.wake, wakeSends++)
      if (a instanceof Error) throw a
      if (a !== 'ok') return a
    }
    return { text: e.text }
  })
  on('prompt.read', () => {
    trace.push('box.read')
    return { value: { text: h.box.text, cursor: h.box.text.length } }
  })
  on('prompt.fill', (_$, e) => {
    h.fills.push({ text: e.text, mode: e.mode })
    trace.push('box.fill')
    const isFilled = nth(o.filled ?? [true], h.fills.length - 1)
    if (isFilled) {
      if (e.mode === 'replace') h.box.text = e.text
      else if (e.mode === 'append') h.box.text += e.text
    }
    return { isFilled }
  })
  return h
}

// --- driving the host --------------------------------------------------------------------

const end = (answer: string, turnId: string, over: { agentId?: string; reason?: 'answer' | 'aborted' | 'error' } = {}) =>
  ({ answer, durationMs: 1, isAborted: over.reason === 'aborted', turnId, reason: over.reason ?? 'answer', ...(over.agentId === undefined ? {} : { agentId: over.agentId }) })

const typed = ($: Engine, text: string, turnId?: string) =>
  $.prompt.submit({ text, wait: false, origin: { kind: 'composer' }, ...(turnId === undefined ? {} : { turnId }) })

const command = ($: Engine, name: 'now' | 'pause', args = '') => $.command.run({ command: `auto-compact:${name}`, args, origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 100 } })

const lastAsk = (h: Host): string => {
  const ask = h.submits.filter(s => s.origin.kind === 'plugin' && !('asUser' in s.origin) && !s.text.startsWith(WAKE_TAG)).at(-1)
  if (ask === undefined) throw new Error('no ask was submitted')
  return ask.text
}

// Threshold turn end, the countdown, the ask, and the ask turn's start (ref 2.5 hooks 2-3; ref 1.7.1-1.7.3).
async function toAskTurn($: Engine, h: Host): Promise<void> {
  await $.turn.complete(end('ok', 't1'))
  await h.clock.advance(COUNTDOWN_MS)
  await $.turn.start({ text: HOST_PREFIX + lastAsk(h), turnId: 'ask1' })
}

// The handoff reply ends the ask turn; the file check passes; the compact timer fires (ref 1.7.4).
async function toCompaction($: Engine, h: Host, reply = READY): Promise<void> {
  await $.turn.complete(end(reply, 'ask1'))
  await h.clock.advance(1_000)
}

// A debug line as key -> value; a quoted value (path, err, why) is kept with its quotes.
const fields = (line: string): Record<string, string> =>
  Object.fromEntries([...line.replace(/^dbg id=/, 'id=').matchAll(/(\S+?)=("(?:[^"\\]|\\.)*"|\S*)/g)].map(m => [m[1] ?? '', m[2] ?? '']))
const matches = (line: string, want: Record<string, string>): boolean => Object.entries(want).every(([k, v]) => fields(line)[k] === v)
const lines = (h: Host, want: Record<string, string>): string[] => h.debug().filter(l => matches(l, want))
const indexOf = (h: Host, want: Record<string, string>): number => h.debug().findIndex(l => matches(l, want))
const one = (h: Host, want: Record<string, string>): Record<string, string> => {
  const found = lines(h, want)
  expect(found.length, `one debug line with ${JSON.stringify(want)} in:\n${h.debug().join('\n')}`).toBe(1)
  return fields(found[0] ?? '')
}

// The full run with nothing held, as the host sees it (ref 2.5; ref 1.7.1-1.7.4; texts from B.3, B.4).
const FULL_RUN = [
  'banner:*** Auto-compaction in 20s ***',
  'banner:*** Auto-compacting: messages will queue ***',
  'submit:ask',
  `stat:${PATH}`,
  'compact',
  'banner:null',
  'toast:Auto-compacted 250000 -> 20000',
]

// --- the fourteen tests of design item 23 ------------------------------------------------

test('t01 load line (design items 10, 11; docs/deviations.md entry 16)', { options: { softThreshold: 120_000 } }, async ($, on) => {
  const h = host(on)
  expect(await $.session.start({ cwd: '/x', surface: 'terminal', isInteractive: true })).toEqual({ cwd: '/x' })
  expect(h.debug()).toHaveLength(1)
  // item 11: the version, the surface, and the five options after defaults are applied.
  expect(h.debug()[0]).toMatch(new RegExp(`^dbg id=[0-9a-f]{4} load=1 v=${PLUGIN_VERSION.replace(/\./g, '\\.')} surface=terminal soft=120000 hard=350000 turns=3 minutes=5 countdown=20$`))
  expect(h.plain()).toEqual([])
})

test('t02 full run from threshold to compaction (ref 2.5)', async ($, on) => {
  const h = host(on)
  expect(await $.turn.complete(end('ok', 't1'))).toEqual({ text: 'ok' }) // hook 2: always next(e)
  await h.clock.advance(COUNTDOWN_MS)
  expect(lastAsk(h).split('\n')[0]).toBe('[auto-compact ask]') // ref B.1
  expect('asUser' in (h.submits[0]?.origin ?? {})).toBe(false)
  await $.turn.start({ text: HOST_PREFIX + lastAsk(h), turnId: 'ask1' })
  await toCompaction($, h)
  expect(h.plain()).toEqual(FULL_RUN)
  // R13, ref B.2: once a handoff is verified, the instructions point at its folder.
  expect(h.compacts[0]).toContain(`read /t/auto-compact/session-rules.md, then ${PATH}, before acting.`)
})

test('t03 message typed over the ask turn is held and replayed (ref 2.5 hook 4; ref 1.10)', async ($, on) => {
  const h = host(on)
  await toAskTurn($, h)
  await typed($, 'first', 'ask1')
  await typed($, 'second', 'ask1')
  await h.clock.settle()
  await toCompaction($, h)
  expect(h.plain().filter(x => !x.startsWith('box.')).slice(3)).toEqual([
    'toast:Held until after compaction: first',
    'toast:Held until after compaction: second',
    `stat:${PATH}`,
    'compact',
    'banner:null',
    'toast:Auto-compacted 250000 -> 20000',
    // ref 1.10 Release: one message, joined by a blank line, as the user's own, after the run's toast.
    'submit:user:first\n\nsecond',
  ])
})

test('t04 a throwing debug log call changes no state and no counter (design item 10)', async ($, on) => {
  // The kit skips a failing ui.log hook, so the plugin's debug() try/catch is unreachable here; this proves only that a failing debug sink changes no state or counter.
  const h = host(on, { debugThrows: true })
  await toAskTurn($, h)
  await toCompaction($, h)
  expect(h.debugTries).toBeGreaterThan(10)
  // The same host calls, in the same order, as the run in t02; no `auto-compact error:` log line, so no handler error was counted (ref 1.13).
  expect(h.plain()).toEqual(FULL_RUN)
})

test('t05 desktop cause 1: a reply the plugin does not recognise (design item 11 cause table)', async ($, on) => {
  const h = host(on)
  await toAskTurn($, h)
  // A subagent's turn end with an empty reply.
  await $.turn.complete(end('', 'sub1', { agentId: 'a1' }))
  expect(one(h, { kind: 'turn', agent: '1', type: 'string', len: '0' }).reason).toBe('answer')
  expect(one(h, { ev: 'turn.complete', main: '0' })).toEqual(expect.objectContaining({ len: '0', markers: 'none', near: '0', fx: '-' }))
  // The ask turn ends with the marker inside a code fence: not a marker (ref 1.8), but the near-miss flag is set.
  const reply = `Done.\n\`\`\`\n${READY}\n\`\`\``
  await $.turn.complete(end(reply, 'ask1'))
  one(h, { kind: 'turn', agent: '0', len: String(reply.length), reason: 'answer' })
  expect(one(h, { ev: 'turn.complete', main: '1', len: String(reply.length) })).toEqual(
    expect.objectContaining({ ph: 'ASKING>ASKING', len: String(reply.length), markers: 'none', pathok: '-', near: '1', reason: 'answer' }),
  )
  // A main turn end with another reason.
  await $.turn.complete(end('', 't2', { reason: 'error' }))
  one(h, { kind: 'turn', reason: 'error', agent: '0' })
  one(h, { ev: 'turn.complete', reason: 'error', main: '1' })
  expect(lines(h, { kind: 'stat' })).toEqual([])
})

test('t06 desktop cause 2: the file check throws (design item 11 cause table)', async ($, on) => {
  const h = host(on, { stat: [new Error('ENOENT: no such file')] })
  await toAskTurn($, h)
  await toCompaction($, h)
  one(h, { ev: 'turn.complete', markers: 'ready', pathok: '1', ph: 'ASKING>COMPACTING' })
  const stat = one(h, { kind: 'stat' })
  expect(stat).toEqual(expect.objectContaining({ path: JSON.stringify(PATH), ok: '0' }))
  expect(stat.err?.startsWith('"')).toBe(true)
  expect(stat.ftype).toBe(undefined)
  expect(indexOf(h, { kind: 'stat' })).toBeLessThan(indexOf(h, { ev: 'handoff.check' }))
  one(h, { ev: 'handoff.check', ph: 'COMPACTING>BACKOFF' })
  expect(h.toasts()).toContain(`Handoff file missing or empty: ${PATH}`) // ref 1.7.4, B.4
  expect(h.trace).not.toContain('compact')
})

test('t06 desktop cause 2: the file is empty (design item 11 cause table)', async ($, on) => {
  const h = host(on, { stat: [file(0, T0 + COUNTDOWN_MS - 2_100)] })
  await toAskTurn($, h)
  await toCompaction($, h)
  one(h, { ev: 'turn.complete', markers: 'ready', pathok: '1' })
  // age = the clock at the check (T0 + COUNTDOWN_MS) less mtimeMs (deviation 16).
  expect(one(h, { kind: 'stat' })).toEqual({ id: expect.any(String), kind: 'stat', path: JSON.stringify(PATH), ok: '0', ftype: 'file', size: '0', age: '2100' })
  expect(h.toasts()).toContain(`Handoff file missing or empty: ${PATH}`)
})

test('t07 desktop cause 3: the compact call is refused (design item 11 cause table)', async ($, on) => {
  // The ask goes out at T0 + COUNTDOWN_MS; the file is written 900 ms later and checked 2.1 s after that (docs/deviations.md entry 18).
  const h = host(on, { stat: [file(5852, T0 + COUNTDOWN_MS + 900)], compact: [new Error('a turn is running')] })
  await toAskTurn($, h)
  await h.clock.advance(3_000)
  await toCompaction($, h)
  expect(one(h, { kind: 'stat' })).toEqual(expect.objectContaining({ ok: '1', ftype: 'file', size: '5852', age: '2100' }))
  one(h, { kind: 'timer', what: 'compact', at: 'set', ms: '1000' })
  const fired = one(h, { kind: 'timer', what: 'compact', at: 'fired' })
  expect(fired.setid).toBe(fired.id)
  one(h, { ev: 'compact.called', step: 'calling' })
  const res = one(h, { kind: 'compact', result: 'rejected' })
  expect(res).toEqual(expect.objectContaining({ before: '-', after: '-' }))
  expect(res.why?.startsWith('"')).toBe(true)
  one(h, { ev: 'compact.result', step: 'rejected', rej: '1' })
  const order = ([{ kind: 'stat' }, { what: 'compact', at: 'fired' }, { ev: 'compact.called' }, { kind: 'compact' }, { ev: 'compact.result' }] as Record<string, string>[]).map(w => indexOf(h, w))
  expect([...order].sort((a, b) => a - b)).toEqual(order)
})

test('t07 desktop cause 3: the compact call is skipped (design item 11 cause table)', async ($, on) => {
  const h = host(on, { compact: [{ skip: 'a hook vetoed it' }] })
  await toAskTurn($, h)
  await toCompaction($, h)
  expect(one(h, { kind: 'compact' })).toEqual({ id: expect.any(String), kind: 'compact', result: 'skip', before: '-', after: '-', why: '"a hook vetoed it"' })
  expect(h.toasts()).toContain('Auto-compact skipped: a hook vetoed it') // ref B.4
})

test('t07 desktop cause 3: the compaction does little (design item 11 cause table)', async ($, on) => {
  const h = host(on, { compact: [{ messages: SUMMARY, tokensBefore: 100_000, tokensAfter: 95_000 }] })
  await toAskTurn($, h)
  await toCompaction($, h)
  expect(one(h, { kind: 'compact' })).toEqual({ id: expect.any(String), kind: 'compact', result: 'done', before: '100000', after: '95000' })
})

test('t08 /auto-compact:now replies (ref 2.5 hook 6; ref 1.12, B.6)', async ($, on) => {
  const h = host(on)
  expect(await command($, 'now', '  keep the tests  ')).toEqual({ text: 'Auto-compact started (forced).' })
  expect(h.submits).toEqual([]) // deferred: not submitted inside command.run (ref 2.5 submitAsk)
  await h.clock.settle()
  const ask = lastAsk(h).split('\n')
  expect(ask).toContain('Focus: keep the tests') // args.trim() (ref 2.5 hook 6; B.1)
  expect(ask[1]).toContain(`Context is at ${TOKENS} tokens`)
  expect(ask[1]).toContain('Mode: forced.')
  expect(h.plain().slice(0, 2)).toEqual(['banner:*** Auto-compacting: messages will queue ***', 'submit:ask'])
  expect(await command($, 'now')).toEqual({ text: 'Auto-compact is already running.' })
  expect(await command($, 'pause')).toEqual({ text: 'Auto-compact paused' })
  expect(await command($, 'now')).toEqual({ text: 'Auto-compact started (forced); it stays paused afterwards.' })
})

test('t09 /auto-compact:pause replies (ref 2.5 hook 6; ref 1.12, B.6)', async ($, on) => {
  const h = host(on)
  expect(await command($, 'pause')).toEqual({ text: 'Auto-compact paused' })
  expect(await command($, 'pause')).toEqual({ text: 'Auto-compact resumed' })
  await $.turn.complete(end('ok', 't1'))
  expect(await command($, 'pause')).toEqual({ text: 'Auto-compact paused' })
  expect(h.plain().slice(-1)).toEqual(['banner:null']) // clearUi: the countdown banner goes
  await command($, 'now')
  expect(await command($, 'pause')).toEqual({ text: 'Auto-compact is running a requested compaction and stays paused afterwards.' })
})

test('t10 a held message is dropped with the reference drop reason (ref 2.5 hook 4; ref 1.10, B.7)', async ($, on) => {
  const h = host(on)
  await toAskTurn($, h)
  expect(await typed($, 'hold me', 'ask1')).toEqual({ drop: HOLD_REASON })
  expect(h.trace).not.toContain('submit:composer:hold me')
  // Only a plain prompt from the prompt box is held (ref 1.10 hold rule; the adapter maps the host's fields).
  const base = { wait: false, turnId: 'ask1' }
  expect(await $.prompt.submit({ ...base, text: 'sdk', origin: { kind: 'sdk' } })).toEqual({ text: 'sdk' })
  expect(await $.prompt.submit({ ...base, text: 'meta', origin: { kind: 'composer' }, isMeta: true })).toEqual({ text: 'meta' })
  expect(await $.prompt.submit({ ...base, text: 'pic', origin: { kind: 'composer' }, attachments: [{ type: 'image' }] })).toEqual({ text: 'pic' })
  expect(await $.prompt.submit({ ...base, text: '/foo', origin: { kind: 'composer' }, command: { name: 'foo', args: '' } })).toEqual({ text: '/foo' })
  expect(h.toasts()).toEqual(['Held until after compaction: hold me'])
})

test('t11 the prompt box is emptied only when it holds exactly the held text (ref 2.5 clearHeld; design item 10)', async ($, on) => {
  const h = host(on, { filled: [false, true] })
  await toAskTurn($, h)
  // The box holds: the held text (fill answers isFilled false), the held text (true), other text.
  for (const [text, box] of [['exact', 'exact'], ['exact', 'exact'], ['other', 'other text']]) {
    h.box.text = box ?? ''
    await typed($, text ?? '', 'ask1')
    await h.clock.settle()
  }
  expect(h.fills).toEqual([{ text: '', mode: 'replace' }, { text: '', mode: 'replace' }])
  expect(lines(h, { kind: 'box' }).map(fields).map(f => `${f.match} ${f.filled}`)).toEqual(['1 0', '1 1', '0 -'])
  // isFilled false is ignored (ref 2.5): no log line, no error.
  expect(h.trace.filter(x => x.startsWith('log:'))).toEqual([])
})

test('t12 a refused compact call is retried at the next main-agent answer turn end (ref 2.5 compactNow; ref 1.6 step 3a; design item 10)', async ($, on) => {
  const h = host(on, { compact: [new Error('a turn is running'), { messages: SUMMARY, tokensBefore: TOKENS, tokensAfter: 20_000 }] })
  await toAskTurn($, h)
  await toCompaction($, h)
  one(h, { kind: 'compact', result: 'rejected' })
  // The original's own rejection line is gone (docs/deviations.md entry 9).
  expect(h.trace.filter(x => x.includes('compaction rejected'))).toEqual([])
  await $.turn.complete(end('sub', 's1', { agentId: 'a1' }))
  await h.clock.advance(5_000)
  expect(lines(h, { kind: 'timer', what: 'compact', at: 'set' })).toHaveLength(1)
  expect(h.compacts).toHaveLength(1)
  await $.turn.complete(end('ok', 't3'))
  expect(lines(h, { kind: 'timer', what: 'compact', at: 'set' })).toHaveLength(2)
  await h.clock.advance(1_000)
  expect(h.compacts).toHaveLength(2)
  expect(h.toasts()).toEqual(['Auto-compacted 250000 -> 20000'])
})

test('t12 an aborted main-agent turn end while COMPACTING rejected settles to BACKOFF with the toast and does not retry compaction (entry 24)', async ($, on) => {
  const h = host(on, { compact: [new Error('a turn is running')] })
  await toAskTurn($, h)
  await toCompaction($, h)
  one(h, { kind: 'compact', result: 'rejected' })
  await $.turn.complete(end('', 't2', { reason: 'aborted' }))
  await h.clock.advance(5_000)
  expect(h.compacts).toHaveLength(1)
  expect(h.plain().slice(-2)).toEqual([
    'banner:null',
    'toast:Auto-compact: not compacting; a turn ended (aborted) before the compaction could run',
  ])
  await $.turn.complete(end('ok', 't3'))
  await h.clock.advance(5_000)
  expect(h.compacts).toHaveLength(1)
})

test('t13 held in the wait before the compact call (design item 9)', async ($, on) => {
  let statDone: (s: FsStat) => void = () => {}
  const pending = new Promise<FsStat>(r => { statDone = r })
  const h = host(on, { stat: [pending] })
  await toAskTurn($, h)
  const ended = $.turn.complete(end(READY, 'ask1'))
  await h.clock.settle()
  // Step verifying: the file check is still out. No turn is running, so no turnId.
  expect(await typed($, 'during the check')).toEqual({ drop: HOLD_REASON })
  one(h, { ev: 'prompt.submit', step: 'verifying', held: '1' })
  statDone(file(5852, T0 + COUNTDOWN_MS))
  await ended
  await h.clock.settle()
  one(h, { ev: 'handoff.check', step: 'scheduled' })
  // Step scheduled: the 1-second wait before the call.
  expect(await typed($, 'during the wait')).toEqual({ drop: HOLD_REASON })
  await h.clock.advance(1_000)
  expect(h.plain().filter(x => x.startsWith('toast:') || x.startsWith('submit:'))).toEqual([
    'submit:ask',
    'toast:Held until after compaction: during the check',
    'toast:Held until after compaction: during the wait',
    'toast:Auto-compacted 250000 -> 20000',
    'submit:user:during the check\n\nduring the wait',
  ])
})

test('t14 not held while compact pending (design item 9)', async ($, on) => {
  let compactDone: (r: SessionCompactResult) => void = () => {}
  const pending = new Promise<SessionCompactResult>(r => { compactDone = r })
  const h = host(on, { compact: [pending] })
  await toAskTurn($, h)
  await toCompaction($, h)
  expect(h.compacts).toHaveLength(1)
  one(h, { ev: 'compact.called', step: 'calling' })
  expect(lines(h, { kind: 'compact' })).toEqual([]) // the call is still out
  expect(await typed($, 'during the call')).toEqual({ text: 'during the call' })
  expect(one(h, { ev: 'prompt.submit' })).toEqual(expect.objectContaining({ step: 'calling', held: '0', fx: '-' }))
  compactDone({ messages: SUMMARY, tokensBefore: TOKENS, tokensAfter: 20_000 })
  await h.clock.settle()
  expect(h.plain().filter(x => x.startsWith('toast:') || x.startsWith('submit:'))).toEqual([
    'submit:ask',
    'submit:composer:during the call',
    'toast:Auto-compacted 250000 -> 20000',
  ])
})

// --- t15-t19, added by the controller ----------------------------------------------------

for (const [label, args] of [['an empty', ''], ['a whitespace-only', ' \t  ']] as const) {
  test(`t15 /auto-compact:now with ${label} argument: no focus (ref 2.5 hook 6, args.trim(); ref B.1)`, async ($, on) => {
    const h = host(on)
    expect(await command($, 'now', args)).toEqual({ text: 'Auto-compact started (forced).' })
    await h.clock.settle()
    expect(lastAsk(h).split('\n').filter(l => l.startsWith('Focus:'))).toEqual([])
    one(h, { ev: 'command.now', focus: '0' })
  })
}

for (const reason of ['clear', 'resume'] as const) {
  test(`t16 session.end ${reason} resets: held messages discarded, banner cleared (ref 2.5 hook 5; ref 1.14, 1.10)`, async ($, on) => {
    const h = host(on)
    await toAskTurn($, h)
    await typed($, 'short', 'ask1')
    await typed($, LONG, 'ask1')
    await h.clock.settle()
    const before = h.plain().length
    await $.session.end({ reason, sessionId: 's1', resume: { id: 's1' } })
    // ref 1.14 gives no order between the discard toasts and the banner.
    expect([...h.plain().slice(before)].sort()).toEqual([
      'banner:null',
      'toast:Held message discarded (session changed): short',
      `toast:Held message discarded (session changed): ${LONG.slice(0, 60)}`,
    ])
    await h.clock.advance(10_000)
    expect(h.trace.filter(x => x.startsWith('submit:user'))).toEqual([])
  })
}

test('t16 session.end with another reason changes nothing (ref 1.14)', async ($, on) => {
  const h = host(on)
  await toAskTurn($, h)
  await typed($, 'kept', 'ask1')
  await h.clock.settle()
  const before = h.plain().length
  await $.session.end({ reason: 'other', sessionId: 's1', resume: { id: 's1' } })
  expect(h.plain().slice(before)).toEqual([])
  await toCompaction($, h)
  expect(h.plain().slice(-2)).toEqual(['toast:Auto-compacted 250000 -> 20000', 'submit:user:kept'])
})

test('t17 non-interactive session: no ask, banner, toast or event line (docs/deviations.md entry 13)', async ($, on) => {
  const h = host(on)
  await $.session.start({ cwd: '/x', surface: null, isInteractive: false })
  expect(await $.turn.complete(end('ok', 't1'))).toEqual({ text: 'ok' })
  await h.clock.advance(10_000)
  expect(await typed($, 'hello')).toEqual({ text: 'hello' })
  expect(await command($, 'now')).toEqual({ text: 'passed to the host' }) // the command hook passes through too
  // A delivery into a running turn passes too, and no wake follows (entry 22).
  await $.turn.start({ text: 'work', turnId: 't2' })
  const notice = { text: 'job done', wait: false, origin: { kind: 'task-notification' as const }, turnId: 't2' }
  expect(await $.prompt.submit(notice)).toEqual({ text: 'job done' })
  await $.turn.complete(end('done', 't2'))
  await h.clock.advance(60_000)
  expect(h.plain().filter(x => x !== 'surfaces')).toEqual(['submit:composer:hello', 'submit:task-notification:job done'])
  // The load line may appear (deviation 16); nothing else is written to debug.
  expect(h.debug()).toHaveLength(1)
  expect(fields(h.debug()[0] ?? '')).toEqual(expect.objectContaining({ load: '1', surface: '-' }))
})

test('t17 Claude Code Desktop: not interactive at start, but a surface is attached, so the mod runs (entry 21)', async ($, on) => {
  const h = host(on, { surfaces: ['desktop'], engine: $ })
  await $.session.start({ cwd: '/x', surface: null, isInteractive: false })
  await toAskTurn($, h)
  expect(lastAsk(h)).toContain('[auto-compact ask]')
  await toCompaction($, h)
  // An SDK host refuses $.session.compact, so the plugin runs /compact with its instructions.
  expect(h.trace).toContain('command:compact')
  expect(h.compacts).toHaveLength(1)
  expect(h.compacts[0]).toContain('handoff snapshot')
  expect(h.toasts()).toContain('Auto-compacted 250000 -> 20000')
  expect(await command($, 'pause')).not.toEqual({ text: 'passed to the host' }) // the commands run too
})

test('t17 Claude Code Desktop: a refused /compact is a rejected compaction (entry 21)', async ($, on) => {
  const h = host(on, { surfaces: ['desktop'], compactCommand: new Error('past a host limit') })
  await $.session.start({ cwd: '/x', surface: null, isInteractive: false })
  await toAskTurn($, h)
  await toCompaction($, h)
  expect(h.compacts).toHaveLength(0)
  expect(h.debug().find(l => l.includes('kind=compact'))).toContain('result=rejected')
})

test('t17 Claude Code Desktop: /compact that ran but did not compact is rejected (entry 21)', async ($, on) => {
  const h = host(on, { surfaces: ['desktop'], compactCommand: 'nothing', engine: $ })
  await $.session.start({ cwd: '/x', surface: null, isInteractive: false })
  await toAskTurn($, h)
  await toCompaction($, h)
  expect(h.compacts).toHaveLength(0)
  expect(h.debug().find(l => l.includes('kind=compact'))).toContain('did not compact: Not enough messages')
})

test('t17 the REPL still compacts directly, never through /compact (entry 21)', async ($, on) => {
  const h = host(on, { surfaces: ['terminal'] })
  await $.session.start({ cwd: '/x', surface: 'terminal', isInteractive: true })
  await toAskTurn($, h)
  await toCompaction($, h)
  expect(h.trace).not.toContain('command:compact')
  expect(h.compacts).toHaveLength(1)
})

test('t17 the surface check failing counts as no surface: every hook passes through (entry 21)', async ($, on) => {
  const h = host(on, { surfaces: new Error('surfaces down') })
  await $.session.start({ cwd: '/x', surface: null, isInteractive: false })
  await $.turn.complete(end('ok', 't1'))
  await h.clock.advance(COUNTDOWN_MS)
  expect(await command($, 'now')).toEqual({ text: 'passed to the host' })
  expect(h.submits).toHaveLength(0)
})

test('t18 a failed replay is toasted, then the error path runs (ref 1.10 Failed replay, R21; ref B.4)', async ($, on) => {
  const h = host(on, { replay: new Error('submit failed') })
  await toAskTurn($, h)
  await typed($, LONG, 'ask1')
  await h.clock.settle()
  await toCompaction($, h)
  const t = h.plain()
  const toast = t.indexOf('toast:Held message not delivered; put back in the prompt box.')
  expect(toast).toBeGreaterThan(t.indexOf(`submit:user:${LONG}`))
  const err = t.findIndex(x => x.startsWith('log:auto-compact error: '))
  expect(err).toBeGreaterThan(toast) // ref 2.5 fail: the log line, then handler.error's toast
  expect(t.findIndex(x => x.startsWith('toast:Auto-compact error: '))).toBeGreaterThan(err)
})

test('t18 a refused replay is toasted and logged, with no error (ref 1.10 Failed replay; ref B.4, B.5)', async ($, on) => {
  const h = host(on, { replay: { drop: 'a Stop stands' } })
  await toAskTurn($, h)
  await typed($, 'short', 'ask1')
  await h.clock.settle()
  await toCompaction($, h)
  // review M2: the box is empty, so the full text goes back in it (t24), then the outcome toast.
  // box.read lines are left out: the stand-in's prompt.fill reads the box too.
  expect(h.plain().filter(x => x !== 'box.read').slice(-4)).toEqual([
    'submit:user:short',
    'box.fill',
    'toast:Held message not delivered; put back in the prompt box.',
    'log:auto-compact: held message not sent: a Stop stands',
  ])
})

test('t19 debug lines never carry message text (plan global constraint; design item 11)', async ($, on) => {
  const S = 'SECRET-XYZ'
  const h = host(on)
  h.box.text = `${S} typed`
  await $.session.start({ cwd: '/x', surface: 'terminal', isInteractive: true })
  await toAskTurn($, h)
  // Entry 25: a delivery over the ask turn, whose line and the wake that follows name it — its text must
  // still stay out of every debug and log line.
  await delivered($, `${S} job done`)
  await typed($, `${S} typed`, 'ask1')
  await h.clock.settle()
  await toCompaction($, h, `Wrote it, ${S}.\n${READY}\nMEMORY-WRITTEN: ~/.claude/CLAUDE.md: ${S} rule`)
  await $.turn.start({ text: `${S} next message`, turnId: 't9' })
  await $.turn.complete(end(`${S} reply\nNOT-NOW: ${S} reason`, 't9'))
  await command($, 'now', `${S} focus`)
  await h.clock.settle()
  await $.turn.start({ text: HOST_PREFIX + lastAsk(h), turnId: 'ask2' })
  await $.turn.complete(end(`${S} forced reply`, 'ask2'))
  await h.clock.advance(60_000)
  // The text was in play: it reached the host's toasts and submits.
  expect(h.plain().filter(x => x.includes(S)).length).toBeGreaterThan(3)
  expect(h.debug().length).toBeGreaterThan(20)
  expect(h.debug().filter(l => l.includes(S))).toEqual([])
  // Entry 25: the delivery's line reaches the wake's list but no log line — the only log line carrying S is
  // the memory notice, the permanent record of a MEMORY-WRITTEN rule (spec 4.15), not message text.
  expect(h.trace.filter(x => x.startsWith('log:') && x.includes(S))).toEqual([`log:[auto-compact ▸ memory] ~/.claude/CLAUDE.md: ${S} rule`])
})

// --- t20-t24, final-review fix wave (docs/deviations.md entries 18 and 19) ---------------

test('t20 a handoff older than the ask fails the check: toast, no compaction (docs/deviations.md entry 18)', async ($, on) => {
  const h = host(on, { stat: [file(5852, T0 + COUNTDOWN_MS - 1)] })
  await toAskTurn($, h)
  await toCompaction($, h)
  one(h, { ev: 'handoff.check', ph: 'COMPACTING>BACKOFF' })
  expect(h.toasts()).toEqual([`Handoff file not written during this run: ${PATH}`])
  expect(h.compacts).toEqual([])
})

test('t20 a stat whose mtimeMs is not a number fails the check (docs/deviations.md entry 18)', async ($, on) => {
  const h = host(on, { stat: [file(5852, Number.NaN)] })
  await toAskTurn($, h)
  await toCompaction($, h)
  expect(h.toasts()).toEqual([`Handoff file not written during this run: ${PATH}`])
  expect(h.compacts).toEqual([])
})

for (const [label, mtime, compacts] of [['written in that turn: compacts', T0 + 6_000, 1], ['older than that turn: no compaction', T0 + 4_000, 0]] as const) {
  test(`t21 a handoff run by hand from WATCH, file ${label} (docs/deviations.md entry 18)`, async ($, on) => {
    const h = host(on, { stat: [file(5852, mtime)] })
    await h.clock.set(T0 + 5_000)
    await $.turn.start({ text: 'run the handoff skill', turnId: 'u1' })
    await h.clock.set(T0 + 7_000)
    await $.turn.complete(end(READY, 'u1'))
    await h.clock.advance(1_000)
    expect(h.compacts).toHaveLength(compacts)
    if (compacts === 0) expect(h.toasts()).toEqual([`Handoff file not written during this run: ${PATH}`])
  })
}

test('t22 forced fallback: attempt 1 stale, attempt 2 no marker, the known path written during the run compacts (docs/deviations.md entry 18)', async ($, on) => {
  // Run 1 compacts on a fresh file and makes PATH the known path; run 2 is a /now.
  const h = host(on, { stat: [file(5852, T0 + COUNTDOWN_MS), file(5852, T0), file(5852, T0 + 10_000_000)] })
  await toAskTurn($, h)
  await toCompaction($, h)
  expect(h.compacts).toHaveLength(1)
  await command($, 'now')
  await h.clock.settle()
  await $.turn.start({ text: HOST_PREFIX + lastAsk(h), turnId: 'ask2' })
  await $.turn.complete(end(READY, 'ask2'))
  await h.clock.settle()
  expect(lastAsk(h).split('\n')[1]).toContain('Mode: forced.')
  await $.turn.start({ text: HOST_PREFIX + lastAsk(h), turnId: 'ask3' })
  await $.turn.complete(end('no marker', 'ask3'))
  await $.turn.complete(end('still none', 't4'))
  await h.clock.advance(1_000)
  expect(h.trace.filter(x => x.startsWith('stat:'))).toHaveLength(3)
  expect(h.compacts).toHaveLength(2)
  expect(h.toasts()).toContain(`Forced handoff failed twice; compacting with the handoff written during this run: ${PATH}`)
})

test('t23 three forced runs with no handoff: the plugin pauses itself and says how to resume (docs/deviations.md entry 19)', async ($, on) => {
  const h = host(on)
  for (let run = 1; run <= 3; run++) {
    expect(await command($, 'now')).toEqual({ text: 'Auto-compact started (forced).' })
    for (const attempt of [1, 2]) {
      await h.clock.settle()
      await $.turn.start({ text: HOST_PREFIX + lastAsk(h), turnId: `r${run}a${attempt}` })
      await $.turn.complete(end('no marker', `r${run}a${attempt}`))
      await $.turn.complete(end('none again', `r${run}a${attempt}b`))
    }
  }
  expect(h.toasts()).toEqual([
    'Forced handoff failed twice; not compacting: no handoff file is known for this session',
    'Forced handoff failed twice; not compacting: no handoff file is known for this session',
    'Auto-compact paused: the forced handoff failed in 3 runs in a row (no handoff file is known for this session). Run /auto-compact:pause to resume.',
  ])
  expect(h.compacts).toEqual([])
  one(h, { ev: 'turn.complete', ph: 'ASKING>PAUSED', cfail: '3' })
  expect(await command($, 'pause')).toEqual({ text: 'Auto-compact resumed' })
})

// --- t24, final-review Minor M2 (M4 is tested in run-each.test.ts) ----------------------------------------------

for (const [label, replay] of [['failed', new Error('submit failed')], ['refused', { drop: 'a Stop stands' }]] as const) {
  test(`t24 a ${label} replay puts the full held text back in an empty prompt box (review M2; ruling R21)`, async ($, on) => {
    const h = host(on, { replay })
    await toAskTurn($, h)
    await typed($, LONG, 'ask1')
    await h.clock.settle()
    const before = h.fills.length // the hold's own box clean-up (t11)
    await toCompaction($, h)
    await h.clock.settle()
    expect(h.fills.slice(before)).toEqual([{ text: LONG, mode: 'replace' }])
    expect(h.box.text).toBe(LONG)
    expect(h.toasts()).toContain('Held message not delivered; put back in the prompt box.')
  })
}

for (const [label, replay] of [['failed', new Error('submit failed')], ['refused', { drop: 'a Stop stands' }]] as const) {
  test(`t24 a ${label} replay appends the held text after text already in the prompt box (review M2; entry 24)`, async ($, on) => {
    const h = host(on, { replay })
    await toAskTurn($, h)
    await typed($, LONG, 'ask1')
    await h.clock.settle()
    h.box.text = 'typed since'
    const before = h.fills.length
    await toCompaction($, h)
    await h.clock.settle()
    expect(h.fills.slice(before)).toEqual([{ text: `\n\n${LONG}`, mode: 'append' }])
    expect(h.box.text).toBe(`typed since\n\n${LONG}`)
    expect(h.toasts()).toContain('Held message not delivered; added to the prompt box after your text.')
  })
}

test('t24 a refused replay leaves the prompt box alone when it already contains the held message (entry 24)', async ($, on) => {
  const h = host(on, { replay: { drop: 'a Stop stands' } })
  await toAskTurn($, h)
  await typed($, LONG, 'ask1')
  await h.clock.settle()
  h.box.text = `typed since\n\n${LONG}`
  const before = h.fills.length
  await toCompaction($, h)
  await h.clock.settle()
  expect(h.fills.slice(before)).toEqual([])
  expect(h.box.text).toBe(`typed since\n\n${LONG}`)
  expect(h.toasts()).toContain('Held message not delivered; already in the prompt box.')
})

test('t24 a refused replay whose append fails keeps the could-not-restore toast with the first 60 chars (entry 24)', async ($, on) => {
  const h = host(on, { replay: { drop: 'a Stop stands' }, filled: [false] })
  await toAskTurn($, h)
  await typed($, LONG, 'ask1')
  await h.clock.settle()
  h.box.text = 'typed since'
  await toCompaction($, h)
  await h.clock.settle()
  expect(h.box.text).toBe('typed since')
  expect(h.toasts()).toContain(`Held message not delivered; could not restore: ${LONG.slice(0, 60)}`)
})

// --- t25-t28, the wake after a run (docs/deviations.md entry 22) ----------------------------------------------

const WAKE_NOT_SENT = (why: string) => `toast:Auto-compact: wake not sent: ${why}. A message that arrived during the handoff may still need handling.`
// A delivery into the running ask turn that is not typed at the prompt (host types: PromptOrigin 'task-notification',
// "delivered into a running turn (`turnId` set)").
const delivered = ($: Engine, text: string, over: Partial<PromptSubmitInput> = {}) =>
  $.prompt.submit({ text, wait: false, origin: { kind: 'task-notification' }, turnId: 'ask1', ...over })

// Entry 25: a delivery into the ask turn is followed by a wake naming it: the line describeDelivery makes from
// the text and the origin the engine attests and the adapter maps (here the default `task-notification`), in the
// wake's text.
const wakeNaming = (text: string) => buildWake([describeDelivery(text, { kind: 'task-notification' })])

for (const [label, over] of [['a background job notice', {}], ['a meta delivery (a subagent report)', { isMeta: true as const }]] as const) {
  test(`t25 ${label} delivered into the ask turn passes, and one wake follows the compaction (entry 22)`, async ($, on) => {
    const h = host(on)
    await toAskTurn($, h)
    expect(await delivered($, 'job done', over)).toEqual({ text: 'job done' }) // passed, not held
    expect(one(h, { ev: 'prompt.submit' })).toEqual(expect.objectContaining({ ph: 'ASKING>ASKING', held: '0', wake: '1', fx: '-' }))
    await toCompaction($, h)
    await h.clock.settle()
    expect(h.plain().slice(-3)).toEqual(['banner:null', 'toast:Auto-compacted 250000 -> 20000', 'submit:wake'])
    const wake = h.submits.at(-1)
    expect(wake?.text).toBe(wakeNaming('job done'))
    // Framed as the plugin's message, not the user's own words: no asUser.
    expect(wake?.origin).toEqual({ kind: 'plugin', name: 'auto-compact' })
    expect(one(h, { ev: 'compact.result' })).toEqual(expect.objectContaining({ wake: '0', fx: 'banner,toast,submitWake' }))
    one(h, { kind: 'send', what: 'wake', result: 'started' })
    expect(h.submits.filter(s => s.text === wakeNaming('job done'))).toHaveLength(1)
  })
}

test('t25 no delivery into the ask turn: no wake (entry 22)', async ($, on) => {
  const h = host(on)
  await toAskTurn($, h)
  await delivered($, 'idle notice', { turnId: undefined }) // starts its own turn: not consumed by the ask turn
  await toCompaction($, h)
  await h.clock.settle()
  expect(h.trace).not.toContain('submit:wake')
  expect(lines(h, { kind: 'send', what: 'wake' })).toEqual([])
})

test('t26 the plugin\'s own prompt over the ask turn is not a delivery; another plugin\'s is (entry 22)', async ($, on) => {
  const h = host(on)
  await toAskTurn($, h)
  await delivered($, 'mine', { origin: { kind: 'plugin', name: 'auto-compact' } })
  await delivered($, 'mine too', { origin: { kind: 'plugin', name: 'auto-compact', asUser: true } })
  expect(lines(h, { ev: 'prompt.submit', wake: '1' })).toEqual([])
  await delivered($, 'theirs', { origin: { kind: 'plugin', name: 'lab' } })
  expect(lines(h, { ev: 'prompt.submit', wake: '1' })).toHaveLength(1)
})

test('t26 a held prompt and a delivery: the replay goes out first, then the wake (entry 22)', async ($, on) => {
  const h = host(on)
  await toAskTurn($, h)
  await delivered($, 'job done')
  await typed($, 'first', 'ask1')
  await h.clock.settle()
  await toCompaction($, h)
  await h.clock.settle()
  expect(h.plain().filter(x => x.startsWith('submit:') || x.startsWith('toast:')).slice(-3)).toEqual([
    'toast:Auto-compacted 250000 -> 20000',
    'submit:user:first',
    'submit:wake',
  ])
})

test('t27 a refused wake goes to the reducer, is kept with a log line and no toast, and is sent again at the next turn end (entry 22)', async ($, on) => {
  const h = host(on, { wake: [{ drop: 'a Stop stands' }, 'ok'] })
  await toAskTurn($, h)
  await delivered($, 'job done')
  await toCompaction($, h)
  await h.clock.settle()
  expect(h.plain().slice(-2)).toEqual(['submit:wake', 'log:auto-compact: wake not sent: a Stop stands; retrying at the end of the next turn'])
  expect(one(h, { kind: 'send', what: 'wake', result: 'refused' }).why).toBe('"a Stop stands"')
  expect(one(h, { ev: 'wake.refused' })).toEqual(expect.objectContaining({ wake: '1', wakeretry: '1' }))
  expect(h.toasts().filter(x => x.startsWith('Auto-compact: wake not sent'))).toEqual([])
  expect(h.fills).toEqual([])
  expect(lines(h, { ev: 'handler.error' })).toEqual([])
  expect(lines(h, { ev: 'ask.dropped' })).toEqual([]) // not an ask's drop
  // The user's next turn ends: the same wake goes out again, and is accepted.
  await $.turn.start({ text: 'hello', turnId: 'u1' })
  await $.turn.complete(end('hi', 'u1'))
  await h.clock.settle()
  expect(h.submits.filter(x => x.text === wakeNaming('job done'))).toHaveLength(2)
  one(h, { kind: 'send', what: 'wake', result: 'started' })
  await $.turn.complete(end('again', 'u2'))
  await h.clock.settle()
  expect(h.submits.filter(x => x.text === wakeNaming('job done'))).toHaveLength(2)
})

test('t27 a wake refused twice: the second refusal gives up with the toast and the log line (entry 22)', async ($, on) => {
  const h = host(on, { wake: [{ drop: 'a Stop stands' }] })
  await toAskTurn($, h)
  await delivered($, 'job done')
  await toCompaction($, h)
  await h.clock.settle()
  await $.turn.complete(end('hi', 'u1'))
  await h.clock.settle()
  expect(h.plain().slice(-3)).toEqual(['submit:wake', WAKE_NOT_SENT('a Stop stands'), 'log:auto-compact: wake not sent: a Stop stands (1 missed)'])
  await $.turn.complete(end('again', 'u2'))
  await h.clock.advance(60_000)
  expect(h.submits.filter(x => x.text === wakeNaming('job done'))).toHaveLength(2)
  expect(lines(h, { ev: 'handler.error' })).toEqual([])
})

test('t27 a failed wake is toasted, then the error path runs (entry 22)', async ($, on) => {
  const h = host(on, { wake: [new Error('submit failed')] })
  await toAskTurn($, h)
  await delivered($, 'job done')
  await toCompaction($, h)
  await h.clock.settle()
  const t = h.plain()
  // The kit skips a throwing hook and reports its own error, so only the shape of the texts is checked (as t18).
  const toast = t.findIndex(x => x.startsWith('toast:Auto-compact: wake not sent: ') && x.endsWith('. A message that arrived during the handoff may still need handling.'))
  expect(toast).toBeGreaterThan(t.indexOf('submit:wake'))
  const err = t.findIndex(x => x.startsWith('log:auto-compact error: '))
  expect(err).toBeGreaterThan(toast)
  expect(t.findIndex(x => x.startsWith('toast:Auto-compact error: '))).toBeGreaterThan(err)
  expect(h.fills).toEqual([])
})

for (const reason of ['clear', 'resume'] as const) {
  test(`t28 session.end ${reason} discards a pending wake (entry 22)`, async ($, on) => {
    const h = host(on)
    await toAskTurn($, h)
    await delivered($, 'job done')
    await $.session.end({ reason, sessionId: 's1', resume: { id: 's1' } })
    await $.turn.complete(end(READY, 'ask1'))
    await h.clock.advance(10_000)
    expect(h.trace).not.toContain('submit:wake')
  })
}

test('t28 Claude Code Desktop: the wake follows a compaction through /compact (entry 21, 22)', async ($, on) => {
  const h = host(on, { surfaces: ['desktop'], engine: $ })
  await $.session.start({ cwd: '/x', surface: null, isInteractive: false })
  await toAskTurn($, h)
  await delivered($, 'job done')
  await toCompaction($, h)
  await h.clock.settle()
  expect(h.trace).toContain('command:compact')
  expect(h.plain().filter(x => x !== 'surfaces').slice(-2)).toEqual(['toast:Auto-compacted 250000 -> 20000', 'submit:wake'])
})

test('t29 an ask turn that ends in error after a delivery: one plugin-framed wake at once (entry 22)', async ($, on) => {
  const h = host(on)
  await toAskTurn($, h)
  await delivered($, 'job done')
  await $.turn.complete(end('', 'ask1', { reason: 'error' }))
  await h.clock.settle()
  const sent = h.submits.filter(x => x.text === wakeNaming('job done'))
  expect(sent).toHaveLength(1)
  expect(sent[0]?.origin).toEqual({ kind: 'plugin', name: 'auto-compact' })
  expect(h.compacts).toEqual([]) // the run still waits in ASKING
  one(h, { kind: 'send', what: 'wake', result: 'started' })
})

test('t30 Stop over the ask turn after a delivery, host accepts: one plugin-framed wake at once; none at the next turn end (entry 22)', async ($, on) => {
  const h = host(on)
  await toAskTurn($, h)
  await delivered($, 'job done')
  await $.turn.complete(end('', 'ask1', { reason: 'aborted' }))
  await h.clock.settle()
  one(h, { ev: 'turn.complete', reason: 'aborted', wake: '0', fx: 'submitWake' })
  const sent = h.submits.filter(x => x.text === wakeNaming('job done'))
  expect(sent).toHaveLength(1)
  expect(sent[0]?.origin).toEqual({ kind: 'plugin', name: 'auto-compact' })
  await $.turn.start({ text: 'carry on', turnId: 'u1' })
  await $.turn.complete(end('done', 'u1'))
  await h.clock.advance(60_000)
  expect(h.submits.filter(x => x.text === wakeNaming('job done'))).toHaveLength(1)
})

test('t30 Stop over the ask turn after a delivery, host refuses (as it does after a person\'s Stop): no toast; an aborted turn end waits; the next answered turn end sends it once (entry 22)', async ($, on) => {
  const STOPPED = 'the session was stopped and nobody has sent input since'
  const h = host(on, { wake: [{ drop: STOPPED }, 'ok'] })
  await toAskTurn($, h)
  await delivered($, 'job done')
  await $.turn.complete(end('', 'ask1', { reason: 'aborted' }))
  await h.clock.settle()
  one(h, { kind: 'send', what: 'wake', result: 'refused' })
  expect(h.toasts().filter(x => x.startsWith('Auto-compact: wake not sent'))).toEqual([])
  await $.turn.complete(end('', 'u0', { reason: 'aborted' }))
  await h.clock.settle()
  expect(h.submits.filter(x => x.text === wakeNaming('job done'))).toHaveLength(1)
  await $.turn.start({ text: 'carry on', turnId: 'u1' })
  await $.turn.complete(end('done', 'u1'))
  await h.clock.settle()
  const sent = h.submits.filter(x => x.text === wakeNaming('job done'))
  expect(sent).toHaveLength(2)
  expect(sent[1]?.origin).toEqual({ kind: 'plugin', name: 'auto-compact' })
  one(h, { kind: 'send', what: 'wake', result: 'started' })
  await $.turn.complete(end('later', 'u2'))
  await h.clock.advance(60_000)
  expect(h.submits.filter(x => x.text === wakeNaming('job done'))).toHaveLength(2)
})

test('t31 an accepted retry is reported to the reducer: wakeretry goes back to 0 (entry 22)', async ($, on) => {
  const h = host(on, { wake: [{ drop: 'a Stop stands' }, 'ok'] })
  await toAskTurn($, h)
  await delivered($, 'job done')
  await $.turn.complete(end('', 'ask1', { reason: 'aborted' }))
  await h.clock.settle()
  one(h, { ev: 'wake.refused', wakeretry: '1' })
  await $.turn.start({ text: 'carry on', turnId: 'u1' })
  await $.turn.complete(end('done', 'u1'))
  await h.clock.settle()
  // Wake 1 was refused; only the retry (wake 2) was taken, so one wake.sent line, with the retry closed.
  expect(one(h, { ev: 'wake.sent' })).toEqual(expect.objectContaining({ wake: '0', wakeretry: '0', wakehold: '0' }))
})

// --- the wake names each missed delivery (docs/deviations.md entry 25) ----------------------------------------------

test('a real <task-notification> and a <cross-session-message> over one ask turn: one wake lists both lines in arrival order (entry 25)', async ($, on) => {
  const h = host(on)
  await toAskTurn($, h)
  const TASK = '<task-notification>\n<task-id>a963f160fd8b6a3cf</task-id>\n<summary>Agent "Opus review" finished</summary>\n</task-notification>'
  const PEER = '<cross-session-message from="wq-xs-sender" from-name="policy-sesh">\nThe review is under way, read-only.\n</cross-session-message>'
  await delivered($, TASK)
  expect(lines(h, { ev: 'prompt.submit', missed: '1' })).toHaveLength(1)
  await delivered($, PEER, { origin: { kind: 'peer' } })
  expect(lines(h, { ev: 'prompt.submit', missed: '2' })).toHaveLength(1)
  await toCompaction($, h)
  await h.clock.settle()
  // One wake, listing both lines in arrival order: the task's id and summary, then the session's name and message.
  expect(h.plain().filter(x => x === 'submit:wake')).toHaveLength(1)
  const wake = h.submits.at(-1)
  expect(wake?.text).toBe(buildWake([
    'Background task a963f160fd8b6a3cf: "Agent \'Opus review\' finished"',
    'Message from session policy-sesh: "The review is under way, read-only."',
  ]))
  expect(one(h, { ev: 'compact.result' })).toEqual(expect.objectContaining({ wake: '0', missed: '0', fx: 'banner,toast,submitWake' }))
})

test('another plugin and a channel: the wake names the plugin and the channel (entry 25)', async ($, on) => {
  const h = host(on)
  await toAskTurn($, h)
  // The adapter maps the origin the engine attests: a plugin's `name`, a channel's `server`.
  await delivered($, 'the build broke again', { origin: { kind: 'plugin', name: 'other' } })
  await delivered($, 'deploy finished', { origin: { kind: 'channel', server: 'slack' } })
  await toCompaction($, h)
  await h.clock.settle()
  const wake = h.submits.at(-1)
  expect(wake?.text).toBe(buildWake([
    'Plugin other: "the build broke again"',
    'Channel slack: "deploy finished"',
  ]))
})

test('an empty or whitespace-only plugin name and channel server fall back to the generic wording (entry 25, PR 2 review)', async ($, on) => {
  const h = host(on)
  await toAskTurn($, h)
  // The adapter trims the attested name/server and leaves a blank one off the origin.
  await delivered($, 'from an unnamed plugin', { origin: { kind: 'plugin', name: '' } })
  await delivered($, 'from a blank-name plugin', { origin: { kind: 'plugin', name: '   ' } })
  await delivered($, 'from a nameless channel', { origin: { kind: 'channel', server: '' } })
  await delivered($, 'from a blank-server channel', { origin: { kind: 'channel', server: '  \t ' } })
  await toCompaction($, h)
  await h.clock.settle()
  const wake = h.submits.at(-1)
  expect(wake?.text).toBe(buildWake([
    'Plugin message: "from an unnamed plugin"',
    'Plugin message: "from a blank-name plugin"',
    'Channel message: "from a nameless channel"',
    'Channel message: "from a blank-server channel"',
  ]))
})

test('a refused-then-retried wake sends the same named list twice (entry 25)', async ($, on) => {
  const h = host(on, { wake: [{ drop: 'a Stop stands' }, 'ok'] })
  await toAskTurn($, h)
  await delivered($, 'job done')
  await toCompaction($, h)
  await h.clock.settle()
  // The first send is refused; the reducer keeps the wake with its list.
  expect(h.plain().slice(-1)).toEqual(['log:auto-compact: wake not sent: a Stop stands; retrying at the end of the next turn'])
  await $.turn.start({ text: 'hello', turnId: 'u1' })
  await $.turn.complete(end('hi', 'u1'))
  await h.clock.settle()
  // The retry carries the same named list, and the host takes it: no give-up toast, no unnamed wake.
  const named = wakeNaming('job done')
  expect(h.submits.filter(x => x.text === named)).toHaveLength(2)
  expect(h.submits.filter(x => x.text.startsWith(WAKE_TAG))).toHaveLength(2)
  expect(h.toasts().filter(x => x.startsWith('Auto-compact: wake not sent'))).toEqual([])
})

// --- t32-t37, the pause shown (docs/deviations.md entry 23) ---------------------------------------------------------

const PAUSED_LINE = 'Auto-compact is paused. Run /auto-compact:pause to resume.'
const PAUSED_BECAUSE = (cause: string) => `Auto-compact is paused (${cause}). Run /auto-compact:pause to resume.`
const COMPACTING = '*** Auto-compacting: messages will queue ***'
const REMINDER_TAIL = 'Run /auto-compact:pause to resume.'

// The band above the prompt, held as the terminal shows it.
const mountBand = ($: Engine) => $.ui.mount({
  plugin: 'auto-compact',
  surface: 'terminal',
  component: 'AbovePrompt',
  props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 20, bodyColumns: 100, scroll: { offset: 0, bodyRows: 20 }, view: {} },
})
// The band's rows, top to bottom, as text and colour.
const bandRows = async (ui: Mounted<'terminal', 'AbovePrompt'>): Promise<string[]> =>
  (await ui.findAll({ type: 'Text' })).map(x => `${String(x.props.color)}:${x.text}`)

test('t32 the band: pause shows the paused line, resume removes it (entry 23)', async ($, on) => {
  host(on)
  const ui = await mountBand($)
  expect(await bandRows(ui)).not.toContain(`warning:${PAUSED_LINE}`)
  await command($, 'pause')
  expect(await bandRows(ui)).toEqual([`warning:${PAUSED_LINE}`])
  await command($, 'pause')
  expect(await bandRows(ui)).not.toContain(`warning:${PAUSED_LINE}`)
})

for (const reason of ['clear', 'resume'] as const) {
  test(`t33 the paused line stays through session.end ${reason}: drawn from the machine, not from \$.state (entry 23)`, async ($, on) => {
    host(on)
    const ui = await mountBand($)
    await command($, 'pause')
    await $.session.end({ reason, sessionId: 's1', resume: { id: 's1' } })
    expect(await bandRows(ui)).toEqual([`warning:${PAUSED_LINE}`])
    expect(await command($, 'pause')).toEqual({ text: 'Auto-compact resumed' })
    expect(await bandRows(ui)).not.toContain(`warning:${PAUSED_LINE}`)
  })
}

test('t34 an automatic pause names its cause in the band (entry 23; deviations entry 19)', async ($, on) => {
  const h = host(on)
  const ui = await mountBand($)
  for (let run = 1; run <= 3; run++) {
    await command($, 'now')
    for (const attempt of [1, 2]) {
      await h.clock.settle()
      await $.turn.start({ text: HOST_PREFIX + lastAsk(h), turnId: `r${run}a${attempt}` })
      await $.turn.complete(end('no marker', `r${run}a${attempt}`))
      await $.turn.complete(end('none again', `r${run}a${attempt}b`))
    }
  }
  expect(await bandRows(ui)).toEqual([`warning:${PAUSED_BECAUSE('the forced handoff failed in 3 runs in a row')}`])
})

test('t35 no paused line during a /now run from PAUSED; it is back, alone, when the run ends (entry 23)', async ($, on) => {
  const h = host(on)
  const ui = await mountBand($)
  await command($, 'pause')
  await command($, 'now')
  expect(await bandRows(ui)).toEqual([`warning:${COMPACTING}`])
  await h.clock.settle()
  await $.turn.start({ text: HOST_PREFIX + lastAsk(h), turnId: 'ask1' })
  await toCompaction($, h)
  expect(h.toasts()).toContain('Auto-compacted 250000 -> 20000')
  expect(await bandRows(ui)).toEqual([`warning:${PAUSED_LINE}`])
})

test('t36 the paused line sits above the memory notices (entry 23; spec 4.15)', async ($, on) => {
  host(on)
  const ui = await mountBand($)
  await command($, 'pause')
  await $.turn.complete(end('MEMORY-WRITTEN: /m/a.md: tabs', 't1'))
  const rows = await bandRows(ui)
  expect(rows.slice(0, 1)).toEqual([`warning:${PAUSED_LINE}`])
  expect(rows).toContain('success:Memory written: /m/a.md: tabs')
})

test('t37 while paused: one reminder toast at soft, at hard and at each 50k step past hard; no ask (entry 23)', async ($, on) => {
  const h = host(on)   // the default thresholds: soft 200000, hard 350000
  await command($, 'pause')
  const answer = async (tokens: number, turnId: string) => {
    h.tokens = tokens
    await $.turn.complete(end('ok', turnId))
  }
  for (const [i, tokens] of [210_000, 220_000, 360_000, 370_000, 420_000, 430_000, 1_000, 420_000].entries()) await answer(tokens, `t${i}`)
  await h.clock.advance(COUNTDOWN_MS * 2)
  expect(h.toasts()).toEqual([
    `Auto-compact is paused, and the context (210000 tokens) is past the soft threshold (200000). ${REMINDER_TAIL}`,
    `Auto-compact is paused, and the context (360000 tokens) is past the hard threshold (350000). ${REMINDER_TAIL}`,
    `Auto-compact is paused, and the context (420000 tokens) is past 400000, 50000 over the hard threshold (350000). ${REMINDER_TAIL}`,
    `Auto-compact is paused, and the context (420000 tokens) is past 400000, 50000 over the hard threshold (350000). ${REMINDER_TAIL}`,
  ])
  expect(h.submits).toEqual([])
  expect(h.trace.filter(x => x.startsWith('banner:*'))).toEqual([])
})

// --- t38-t40, the PR 1 review fixes (docs/deviations.md entry 24, amended) --------------------------------------------

// Step 0 with held prompts on an aborted end: the run settles without the step-0 toast, and the adapter
// puts the held text back in the prompt box (the host refuses even asUser submits right after a Stop).
const RESTORED = 'Auto-compact: not compacting (turn stopped); held message put back in the prompt box.'
const notCompacting = (h: Host) => h.toasts().filter(x => x.startsWith('Auto-compact: not compacting'))

test('t38 step-0 aborted with held prompts and an empty prompt box: no submit, the joined held text goes back in the box, one outcome toast (entry 24)', async ($, on) => {
  const h = host(on, { compact: [new Error('a turn is running')] })
  await toAskTurn($, h)
  await typed($, 'first', 'ask1')
  await typed($, 'second', 'ask1')
  await h.clock.settle()
  await toCompaction($, h)
  one(h, { kind: 'compact', result: 'rejected' })
  await $.turn.complete(end('', 't2', { reason: 'aborted' }))
  await h.clock.settle()
  // No replay: after a Stop the host refuses even an asUser submit (entry 24's probes).
  expect(h.submits.filter(s => 'asUser' in s.origin && s.origin.asUser)).toEqual([])
  expect(h.box.text).toBe('first\n\nsecond')
  expect(h.fills).toEqual([{ text: 'first\n\nsecond', mode: 'replace' }])
  one(h, { kind: 'box', what: 'restore', empty: '1', filled: '1' })
  expect(notCompacting(h)).toEqual([RESTORED])
})

test('t39 step-0 aborted with held prompts and a prompt box in use: appends after existing text, no submit, one outcome toast (entry 24)', async ($, on) => {
  const h = host(on, { compact: [new Error('a turn is running')] })
  await toAskTurn($, h)
  await typed($, LONG, 'ask1')
  await h.clock.settle()
  h.box.text = 'draft'
  await toCompaction($, h)
  await $.turn.complete(end('', 't2', { reason: 'aborted' }))
  await h.clock.settle()
  expect(h.submits.filter(s => 'asUser' in s.origin && s.origin.asUser)).toEqual([])
  expect(h.fills).toEqual([{ text: `\n\n${LONG}`, mode: 'append' }])
  expect(h.box.text).toBe(`draft\n\n${LONG}`)
  expect(notCompacting(h)).toEqual(['Auto-compact: not compacting (turn stopped); held message added to the prompt box after your text.'])
})

test('t39 step-0 aborted when the prompt box already contains the held message: box unchanged, no duplicate, one outcome toast (entry 24)', async ($, on) => {
  const h = host(on, { compact: [new Error('a turn is running')] })
  await toAskTurn($, h)
  await typed($, LONG, 'ask1')
  await h.clock.settle()
  h.box.text = `draft\n\n${LONG}`
  await toCompaction($, h)
  await $.turn.complete(end('', 't2', { reason: 'aborted' }))
  await h.clock.settle()
  expect(h.submits.filter(s => 'asUser' in s.origin && s.origin.asUser)).toEqual([])
  expect(h.fills).toEqual([])
  expect(h.box.text).toBe(`draft\n\n${LONG}`)
  expect(notCompacting(h)).toEqual(['Auto-compact: not compacting (turn stopped); held message is already in the prompt box.'])
})

test('t39 step-0 aborted when appending fails: box unchanged, could-not-restore toast with first 60 chars (entry 24)', async ($, on) => {
  const h = host(on, { compact: [new Error('a turn is running')], filled: [false] })
  await toAskTurn($, h)
  await typed($, LONG, 'ask1')
  await h.clock.settle()
  h.box.text = 'draft'
  await toCompaction($, h)
  await $.turn.complete(end('', 't2', { reason: 'aborted' }))
  await h.clock.settle()
  expect(h.box.text).toBe('draft')
  expect(notCompacting(h)).toEqual([`Auto-compact: not compacting (turn stopped); could not restore held message: ${LONG.slice(0, 60)}`])
})

test('t39 decision-38 clean-up still leaves the box alone when it holds a draft plus the appended held message (decision 38; entry 24)', async ($, on) => {
  const h = host(on)
  await toAskTurn($, h)
  h.box.text = 'draft\n\nhold me'
  await typed($, 'hold me', 'ask1')
  await h.clock.settle()
  expect(h.fills).toEqual([])
  expect(h.box.text).toBe('draft\n\nhold me')
})

test('t40 step-0 aborted with a held prompt and a pending wake: the box is filled before the wake goes out, and the refused wake is kept and retried at the next answered turn end (entries 22, 24)', async ($, on) => {
  const STOPPED = 'the session was stopped and nobody has sent input since'
  const h = host(on, { compact: [new Error('a turn is running')], wake: [{ drop: STOPPED }, 'ok'] })
  await toAskTurn($, h)
  await delivered($, 'job done')
  await typed($, 'hold me', 'ask1')
  await h.clock.settle()
  await toCompaction($, h)
  one(h, { kind: 'compact', result: 'rejected' })
  await $.turn.complete(end('', 't2', { reason: 'aborted' }))
  await h.clock.settle()
  // The restore runs inline, so the box is filled before the wake's deferred submit goes out.
  expect(h.box.text).toBe('hold me')
  expect(indexOf(h, { kind: 'box', what: 'restore' })).toBeLessThan(h.trace.indexOf('submit:wake'))
  expect(notCompacting(h)).toEqual([RESTORED])
  // The wake is refused (the host refuses input right after a Stop): kept, with the log line, and
  // retried at the next answered turn end (entry 22).
  expect(h.plain().slice(-1)).toEqual([`log:auto-compact: wake not sent: ${STOPPED}; retrying at the end of the next turn`])
  await $.turn.complete(end('done', 'u1'))
  await h.clock.settle()
  expect(h.submits.filter(x => x.text === wakeNaming('job done'))).toHaveLength(2)
  one(h, { kind: 'send', what: 'wake', result: 'started' })
})
