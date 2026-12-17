import { test, expect } from 'claude-code/testing'
import { formatAdapterLine, formatEventLine, formatLoadLine } from '../hooks/lib/debug-line'
import { initialState } from '../hooks/lib/reducer'
import type { Config, Effect, Event, State } from '../hooks/lib/reducer'

const CFG: Config = { softThreshold: 150000, hardThreshold: 300000, retryTurns: 3, retryMinutes: 5, countdownSeconds: 5 }
const PATH = '/private/tmp/x/auto-compact/handoff.md'
const st = (o: Partial<State> = {}): State => ({ ...initialState(), ...o })
const turn = (answer: unknown, extra: Partial<Extract<Event, { type: 'turn.complete' }>> = {}): Event =>
  ({ type: 'turn.complete', nowMs: 1, isMainAgent: true, reason: 'answer', answer: answer as string, ...extra })
const line = (answer: unknown) => formatEventLine('7f3a', st(), turn(answer), st(), [])

test('load line', () => {
  expect(formatLoadLine('7f3a', '0.1.0', 'terminal', CFG)).toBe(
    'dbg id=7f3a load=1 v=0.1.0 surface=terminal soft=150000 hard=300000 turns=3 minutes=5 countdown=5')
  expect(formatLoadLine('7f3a', '0.1.0', undefined, CFG)).toContain(' surface=- ')
})

test('turn.complete example from item 11', () => {
  const ready = `HANDOFF-READY: ${PATH} (40 lines)`
  const reply = 'x'.repeat(118 - ready.length - 1) + '\n' + ready
  expect(reply.length).toBe(118)
  const before = st({ phase: 'ASKING', mode: 'normal', tokensAtAsk: 41250, askTurnId: 't1' })
  const after = st({ phase: 'COMPACTING', mode: 'normal', compact: 'verifying', tokensAtAsk: 41250, held: ['m'] })
  const out = formatEventLine('7f3a', before, turn(reply, { tokens: 43800 }), after, [{ type: 'verifyHandoff', path: PATH }])
  expect(out).toBe('dbg id=7f3a ev=turn.complete ph=ASKING>COMPACTING mode=normal step=verifying ' +
    'ask=0 nomark=0 fail=0 rej=0 cfail=0 guard=- backoff=- good=0 rtp=0 asked=0 held=1 wake=0 wakeretry=0 wakehold=0 missed=0 ' +
    'notices=0 focus=0 dropnoted=0 tokask=41250 tok=43800 ' +
    'reason=answer main=1 len=118 markers=ready pathok=1 near=0 fx=verifyHandoff')
})

test('reply shapes', () => {
  expect(line('')).toContain('len=0 markers=none pathok=- near=0')
  expect(line(42)).toContain('len=-')
  expect(line(`HANDOFF-READY: /a/b.md (3 lines)`)).toContain('markers=ready pathok=0')
})

test('reply text never appears', () => {
  expect(line('SECRET-TEXT-123 hello')).not.toContain('SECRET-TEXT-123')
})

test('near-miss flag', () => {
  expect(line('```\nHANDOFF-READY: ' + PATH + ' (3 lines)\n```')).toContain('markers=none pathok=- near=1')
  expect(line('handoff-ready: ' + PATH + ' (3 lines)')).toContain('near=1')
  expect(line(`HANDOFF-READY: ${PATH} (3 lines)\nNOT-NOW: busy`)).toContain('markers=ready pathok=1 near=0')
  expect(line('NOT-NOW: busy')).toContain('markers=notnow pathok=- near=0')
  expect(line('see > MEMORY-WRITTEN: a: b')).toContain('near=1')
})

test('handler.error and ignored events', () => {
  const err = formatEventLine('7f3a', st(), { type: 'handler.error', message: 'boom' }, st(), [])
  expect(err).toContain('err="boom" fx=-')
  const ign = formatEventLine('7f3a', st(), { type: 'countdown.done', nowMs: 0 }, st(), [])
  expect(ign).toContain('ph=WATCH>WATCH')
  expect(ign).toContain(' fx=-')
})

test('state fields', () => {
  const after = st({ mode: 'forced', guard: { baseline: null }, backoff: { sinceMs: 0, turns: 2 }, lastGoodHandoff: PATH,
    returnToPaused: true, focus: 'f', dropNoticed: true, memoryNotices: [{ file: 'a', rule: 'b' }], askAttempts: 1, wake: true })
  const out = formatEventLine('1', st(), { type: 'command.now', nowMs: 1, tokens: 5 }, after,
    [{ type: 'cancelTimers' }, { type: 'toast', text: 'secret' }])
  expect(out).toContain('mode=forced step=idle ask=1')
  expect(out).toContain('guard=unset backoff=2 good=1 rtp=1')
  expect(out).toContain(' held=0 wake=1 wakeretry=0 wakehold=0 missed=0 notices=1')   // the wake after a run (docs/deviations.md entry 22); its list's count (entry 25)
  expect(out).toContain('notices=1 focus=1 dropnoted=1 tokask=- tok=5 fx=cancelTimers,toast')
  expect(out).not.toContain('secret')
})

test('the missed count is the list length, never the text (docs/deviations.md entry 25)', () => {
  const after = st({ wake: true, missed: ['Message: "SECRET-DELIVERY"', 'Background task t1: job done'] })
  const out = formatEventLine('1', st(), { type: 'command.now', nowMs: 1, tokens: 5 }, after, [])
  expect(out).toContain('wake=1 wakeretry=0 wakehold=0 missed=2')
  expect(out).not.toContain('SECRET-DELIVERY')
  expect(out).not.toContain('job done')
})

test('adapter lines', () => {
  expect(formatAdapterLine('7f3a', 'turn', { reason: 'answer', agent: false, type: 'string', len: 118 }))
    .toBe('dbg id=7f3a kind=turn reason=answer agent=0 type=string len=118')
  expect(formatAdapterLine('7f3a', 'stat', { path: PATH, ok: true, ftype: 'file', size: 5852, age: 2100 }))
    .toBe(`dbg id=7f3a kind=stat path="${PATH}" ok=1 ftype=file size=5852 age=2100`)
  expect(formatAdapterLine('7f3a', 'compact', { result: 'done', before: 61200, after: 9800, why: undefined }))
    .toBe('dbg id=7f3a kind=compact result=done before=61200 after=9800 why=-')
  expect(formatAdapterLine('7f3a', 'send', { what: 'replay', result: 'started' }))
    .toBe('dbg id=7f3a kind=send what=replay result=started')
  expect(formatAdapterLine('7f3a', 'box', { match: true, filled: true }))
    .toBe('dbg id=7f3a kind=box match=1 filled=1')
  expect(formatAdapterLine('7f3a', 'timer', { what: 'compact', at: 'fired', setid: '7f3a' }))
    .toBe('dbg id=7f3a kind=timer what=compact at=fired setid=7f3a')
})

test('path with a space stays one token', () => {
  const p = '/private/tmp/a b/auto-compact/handoff.md'
  const out = formatAdapterLine('7f3a', 'stat', { path: p, ok: false, err: 'no "file"' })
  expect(out).toContain(`path="${p}"`)
  expect(out).toContain('err="no \\"file\\""')
  const tokens = out.match(/(?:[^\s"]|"(?:[^"\\]|\\.)*")+/g) ?? []
  expect(tokens.filter((t) => t.startsWith('path=')).length).toBe(1)
})

test('missing handler.error message writes err=-', () => {
  const e = { type: 'handler.error' } as unknown as Event
  expect(formatEventLine('7f3a', st(), e, st(), [])).toContain(' err=- fx=-')
})

test('one row per remaining event type', () => {
  const rows: [Event, Partial<State>, Partial<State>, Effect[], string][] = [
    [{ type: 'handoff.check', path: PATH, ok: true, nowMs: 1 }, { phase: 'COMPACTING' }, { phase: 'COMPACTING' }, [{ type: 'scheduleCompact', delayMs: 10 }], 'COMPACTING>COMPACTING fx=scheduleCompact'],
    [{ type: 'compact.called' }, { phase: 'COMPACTING' }, { phase: 'COMPACTING', compact: 'calling' }, [], 'COMPACTING>COMPACTING'],
    [{ type: 'compact.result', nowMs: 1, result: { tokensBefore: 5, tokensAfter: 2 } }, { phase: 'COMPACTING' }, { phase: 'WATCH' }, [{ type: 'rememberHandoff', path: PATH }, { type: 'banner', text: null }], 'COMPACTING>WATCH'],
    [{ type: 'command.pause' }, { phase: 'WATCH' }, { phase: 'PAUSED' }, [{ type: 'cancelTimers' }], 'WATCH>PAUSED'],
    [{ type: 'turn.start', isMainAgent: true, text: 'SECRET', turnId: 't', nowMs: 0 }, { phase: 'COUNTDOWN' }, { phase: 'WATCH' }, [{ type: 'cancelTimers' }], 'COUNTDOWN>WATCH'],
    [{ type: 'prompt.submit', text: 'SECRET', fromComposer: true, isCommand: false, hasAttachments: false, isMeta: false, fromSelf: false }, { phase: 'ASKING' }, { phase: 'ASKING', held: ['SECRET'] }, [{ type: 'holdPrompt' }], 'ASKING>ASKING'],
    [{ type: 'ask.dropped', reason: 'r', nowMs: 1 }, { phase: 'ASKING' }, { phase: 'WATCH' }, [], 'ASKING>WATCH'],
    [{ type: 'reset' }, { phase: 'PAUSED' }, { phase: 'WATCH' }, [], 'PAUSED>WATCH'],
  ]
  for (const [ev, b, a, fx, want] of rows) {
    const out = formatEventLine('7f3a', st(b), ev, st(a), fx)
    expect(out).toContain(`ev=${ev.type} ph=${want.split(' ')[0]}`)
    expect(out.endsWith(` fx=${fx.length ? fx.map((e) => e.type).join(',') : '-'}`)).toBe(true)
    expect(out).not.toContain('SECRET')
  }
})
