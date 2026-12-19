// Tests for check.mjs. Run with bun:  AC_LIB=<dir holding log.ts and handoff.ts> bun test <this folder>
//
// The fixture logs are built with the plugin's real formatters (core/log.ts), so a change to the debug-line
// schema breaks these tests. The fixed message texts the transcript checks look for come from the real
// core/handoff.ts. Where is that code? AC_LIB names the folder (bash lib.sh archive-lib <sha> <dir> makes one
// from a commit; inside the plugin repo at tests/live/ the default ../../core is used).
import { afterAll, describe, expect, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseDebugLog, loadRun, runChecks, formatResult, findSequence, configuredRetryTurns, compactionReset, summarize, TOAST_RE, hostCommandLines } from './check.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const LIB = [process.env.AC_LIB, path.resolve(here, '../../core')].filter(Boolean).find((d) => fs.existsSync(path.join(d, 'log.ts')))
if (!LIB) throw new Error('check.test.mjs: set AC_LIB to a folder holding log.ts and handoff.ts (bash lib.sh archive-lib <sha> <dir>)')
process.env.AC_LIB = LIB
const F = await import(path.join(LIB, 'log.ts'))
const H = await import(path.join(LIB, 'handoff.ts'))

// ---- fixture builders ----------------------------------------------------------------------
const T0 = Date.parse('2026-12-17T22:00:00.000Z')
const iso = (sec) => new Date(T0 + sec * 1000).toISOString()
const ID = 'ab12'
const OPTS = { version: '1.0.0', root: '/private/tmp/ac-live-src-abc1234', surface: 'terminal', soft: 1000, hard: 900000, retryTurns: 3, retryMinutes: 5, countdownSeconds: 8, loopGuardTokens: 900000 }

/** entries: a string (plugin line), or { t: seconds, line } or { t, host } (a host line) or { t, raw } */
function mkLog(entries) {
  let t = 0
  const out = []
  for (const e of entries) {
    const o = typeof e === 'string' ? { line: e } : e
    t = o.t ?? t + 0.5
    if (o.raw !== undefined) out.push(o.raw)
    else if (o.host !== undefined) out.push(`${iso(t)} [DEBUG] ${o.host}`)
    else out.push(`${iso(t)} [DEBUG] [plugin:auto-compact] ${o.line}`)
  }
  return out.join('\n') + '\n'
}

let counter = 0
const TMP_BASE = process.env.AC_TEST_TMP ?? os.tmpdir()
const madeDirs = [] // every folder this file makes; removed in afterAll so a test run leaves nothing behind
const mkTmp = (prefix) => {
  const d = fs.mkdtempSync(path.join(TMP_BASE, prefix))
  madeDirs.push(d)
  return d
}
afterAll(() => {
  for (const d of madeDirs) fs.rmSync(d, { recursive: true, force: true })
})
function mkRun({ log = '', transcript = null, facts = {}, marks = {}, handoff = null, files = {}, panes = {} }) {
  const dir = mkTmp(`ac-check-test-${++counter}-`)
  fs.writeFileSync(path.join(dir, 'debug.log'), log)
  const f = { ...facts }
  if (transcript) {
    const p = path.join(dir, 'transcript.jsonl')
    fs.writeFileSync(p, transcript.map((r) => JSON.stringify(r)).join('\n') + '\n')
    f.transcript = p
    f.transcripts = p
  }
  if (handoff !== null) {
    const p = path.join(dir, 'handoff.md')
    fs.writeFileSync(p, handoff)
    f.handoff = p
  }
  fs.writeFileSync(path.join(dir, 'facts.txt'), Object.entries(f).map(([k, v]) => `${k}=${v}`).join('\n') + '\n')
  fs.writeFileSync(path.join(dir, 'marks.txt'), Object.entries(marks).map(([k, sec]) => `${k} ${iso(sec)}`).join('\n') + '\n')
  for (const [name, text] of Object.entries(panes)) fs.writeFileSync(path.join(dir, `pane-${name}.txt`), text)
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true })
    fs.writeFileSync(path.join(dir, name), text)
  }
  return dir
}

async function grade(id, dir) {
  return runChecks(id, loadRun(dir))
}
const find = (results, id) => results.find((r) => r.id === id)
const statusOf = (results, id) => find(results, id)?.status
const fails = (results) => results.filter((r) => r.status === 'FAIL')
const show = (results) => results.map(formatResult).join('\n')

// real formatters, short names
const load = (o = {}) => F.formatLoadLine(ID, { ...OPTS, ...o })
const state = (from, to, cause, backoff = 0, tokens = 21000) => F.formatTriggerStateLine(ID, { from, to, event: cause, tokens, backoff })
const cd = (action, gen = 1) => F.formatTriggerCountdownLine(ID, { action, seconds: 8, gen, tokens: 21000 })
const chkStart = (gen = 1) => F.formatTriggerCheckStartLine(ID, { gen, timeoutMs: 30000 })
const chkEnd = (result, reason = 'mid_edit', gen = 1, extra = {}) => F.formatTriggerCheckEndLine(ID, { gen, result, reason, ms: 2100, outputTokens: 30, ...extra })
const cmd = (result = 'ran') => F.formatTriggerCommandLine(ID, { result, failures: 0 })
const reset = (reason = 'compaction') => F.formatTriggerResetLine(ID, { reason, wasPaused: false }) // only /clear, resume and unload log this; a compaction does not
const compactDone = (from = 'compacting') => F.formatTriggerStateLine(ID, { from, to: 'idle', event: 'compact.completed', tokens: 21000, backoff: null })
const cancelCd = () => cd('cancel')
const guard = (action = 'baseline') => F.formatTriggerLoopGuardLine(ID, { action, tokens: 52000, baseline: 52000, guard: 900000 })
const entry = (call, o = {}) => F.formatCompactEntryLine(ID, call, { trigger: 'manual', ownCompact: true, hasAgent: false, precompute: false, present: true, turnCount: 0, path: 'fork', ...o })
const gather = (call, o = {}) => F.formatCompactGatherLine(ID, call, { hasScratchpad: true, rulesChars: 0, git: 'ok', unseenCount: 1, unseenChars: 60, unseenCut: false, suffixCount: 0, toolResultCount: 0, ...o })
const fork = (call, o = {}) => F.formatCompactForkLine(ID, call, { ms: 9000, result: 'answered', abortBy: 'none', replyChars: 900, outputTokens: 400, delimiterFound: true, part1Chars: 700, part2Chars: 150, part2Usable: true, validHandoff: true, ...o })
const files = (call, o = {}) => F.formatCompactFilesLine(ID, call, { rotation: 'ok', handoff: 'ok', rules: 'written', ...o })
const ret = (call, o = {}) => F.formatCompactReturnLine(ID, call, { kind: 'handoff', messages: 1, nextResult: 'compacted', pointerAdded: false, ...o })

const handoffText = (extra = 'PELICAN-3071') =>
  H.buildHandoffMessage({ now: '2026-12-17T22:00:30Z', trigger: 'plugin', tokens: '21000', handoffText: `## Task State\nFINAL-REPLY was ${extra}`, sessionRulesText: '- none', paths: { handoffDir: '/private/tmp/x/scratchpad/auto-compact', transcriptPath: '/x/t.jsonl' } }).text
// the plugin's real toast texts, built the way register.ts builds them (a drift guard below checks them against register.ts)
const FALLBACK_TOAST = (reason = 'invalid-handoff') => `auto-compact: handoff failed (${reason}); used built-in compaction`
const FILES_TOAST = 'auto-compact: handoff succeeded, but saving files failed'
const pointerText = () => H.buildFallbackPointerMessage({ reason: 'nothing-to-fork', handoffDir: null, lastHandoffMtimeIso: null, transcriptPath: '/x/t.jsonl' }).text

// transcript rows
const U = (text, sec, extra = {}) => ({ type: 'user', message: { role: 'user', content: text }, timestamp: iso(sec), ...extra })
const A = (text, sec) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] }, timestamp: iso(sec) })
const BOUNDARY = (sec) => ({ type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted', compactMetadata: { trigger: 'manual' }, timestamp: iso(sec) })

// ---- the L1a run, passing --------------------------------------------------------------------
function l1aPass(o = {}) {
  const log = mkLog([
    { t: 1, line: load() },
    { host: 'unrelated host line mentioning compact' },
    { t: 10, line: state('idle', 'countdown', 'turn.complete') },
    cd('start'),
    { t: 18, line: cd('done') },
    state('countdown', 'checking', 'countdown.done'),
    chkStart(),
    { t: 20, line: chkEnd('safe', 'ok') },
    state('checking', 'compacting', 'check.result'),
    ...(o.pre ?? []),
    { t: 20.5, line: o.entry ?? entry('c1') },
    F.formatCompactUsageLine(ID, 'c1', { status: 'unavailable', tokens: null }),
    o.gather ?? gather('c1'),
    { t: 30, line: fork('c1', o.fork) },
    files('c1', o.files),
    { t: 30.4, line: compactDone() },
    { t: 30.5, line: o.ret ?? ret('c1') },
    cmd('ran'),
    { t: 45, line: guard('baseline') },
  ])
  const transcript = [
    U('Do two things ...', 1),
    A('FINAL-REPLY: PELICAN-3071', 8),
    BOUNDARY(30.5),
    U(handoffText(), 30.6),
    U('Reply with exactly: TYPED-DURING-HOOK-OK', 21, { origin: { kind: 'human' } }),
    A('TYPED-DURING-HOOK-OK', 32),
    U('Another Claude session sent a message:\n<agent-message from="a5e623c42e8e1b617">\n[Subagent hand-back] The report follows:\n  SUBAGENT-REPORT-9182\n</agent-message>', o.agentAt ?? 52, { origin: { kind: 'peer' } }),
    A('The subagent reported.', 53),
    U('What was the FINAL-REPLY codeword from before the compaction? Answer with just the codeword.', 60),
    A('PELICAN-3071', 62),
  ]
  return mkRun({ log, transcript: o.mutate ? o.mutate(transcript) : transcript, handoff: o.handoff ?? '## Task State\nFINAL-REPLY PELICAN-3071\n', marks: o.marks ?? { typed_during_hook: 21 }, facts: { sub_sleep: 40 } })
}

describe('parseDebugLog', () => {
  test('parses real formatter lines, with a host prefix, null as -, an empty value and the call id', () => {
    const text = mkLog([
      F.formatTriggerStateLine(ID, { from: 'idle', to: 'countdown', event: 'turn.complete', tokens: null, backoff: null }),
      { host: '[plugin:auto-compact] [auto-compact] $.ui.log (to debug) echo is not a plugin line' },
      F.formatTriggerCheckEndLine(ID, { gen: 2, result: 'not-now', reason: '', ms: 5, outputTokens: null }),
      F.formatCompactForkLine(ID, 'c9', { ms: 1, result: 'nothing-to-fork', abortBy: 'none', replyChars: 0, outputTokens: null, delimiterFound: false, part1Chars: 0, part2Chars: 0, part2Usable: false, validHandoff: false }),
    ])
    const p = parseDebugLog(text)
    expect(p.errors).toEqual([])
    expect(p.records.length).toBe(3)
    const [s, c, f] = p.records
    expect(s.event).toBe('trigger.state')
    expect(s.f.ctx).toBeNull()
    expect(s.f.backoff).toBeNull()
    expect(s.load).toBe(ID)
    expect(s.call).toBeNull()
    expect(s.ts).toBe(iso(0.5))
    expect(c.f.reason).toBe('')
    expect(c.f.out).toBeNull()
    expect(f.call).toBe('c9')
    expect(f.f.result).toBe('nothing-to-fork')
    expect(f.f.validHandoff).toBe('false')
  })

  test('lines from two different call ids stay separate, and a free-text reason collapses to one token', () => {
    const text = mkLog([
      entry('c1'),
      entry('c2', { path: 'loop-guard-fallback', turnCount: 2 }),
      F.formatTriggerCheckEndLine(ID, { gen: 1, result: 'not-now', reason: 'mid edit\nof three files', ms: 1, outputTokens: 3 }),
    ])
    const p = parseDebugLog(text)
    expect(p.records.map((r) => r.call)).toEqual(['c1', 'c2', null])
    expect(p.records[1].f.path).toBe('loop-guard-fallback')
    expect(p.records[2].f.reason).toBe('mid_edit_of_three_files')
  })

  test('a plugin line that does not fit the schema is reported with its line number', () => {
    const text = mkLog([load(), { line: 'load=ab12 event=trigger.state from=idle to=countdown ctx=' }, { line: '[auto-compact] load=ab12 event=trigger.state from=idle to broken' }])
    const p = parseDebugLog(text)
    // line 2 has no "[auto-compact] load=" marker, so it is just a host line; line 3 has the marker and a broken pair
    expect(p.records.length).toBe(1)
    expect(p.errors.length).toBe(1)
    expect(p.errors[0].n).toBe(3)
  })
})

describe('findSequence', () => {
  test('a group may match in either order; a later step must come after the whole group', async () => {
    const ctx = loadRun(mkRun({ log: mkLog([cd('start'), state('idle', 'countdown', 'turn.complete'), cd('done')]) }))
    const ok = findSequence(ctx, [[{ ev: 'trigger.state', where: { to: 'countdown' } }, { ev: 'trigger.countdown', where: { action: 'start' } }], { ev: 'trigger.countdown', where: { action: 'done' } }])
    expect(ok.ok).toBe(true)
    const bad = findSequence(ctx, [{ ev: 'trigger.countdown', where: { action: 'done' } }, { ev: 'trigger.countdown', where: { action: 'start' } }])
    expect(bad.ok).toBe(false)
  })
})

describe('L1a', () => {
  test('a passing run has no FAIL, and reports the subagent timing as INFO with a rerun hint', async () => {
    const r = await grade('L1a', l1aPass())
    expect(fails(r)).toEqual([])
    expect(statusOf(r, 'L1a.path1')).toBe('PASS')
    expect(statusOf(r, 'L1a.entry')).toBe('PASS')
    expect(statusOf(r, 'L1a.return')).toBe('PASS')
    expect(statusOf(r, 'L1a.handoff-row')).toBe('PASS')
    expect(statusOf(r, 'L1a.no-summary')).toBe('PASS')
    expect(statusOf(r, 'L1a.typed')).toBe('PASS')
    expect(statusOf(r, 'L1a.final')).toBe('PASS')
    expect(statusOf(r, 'L1a.baseline')).toBe('PASS')
    expect(statusOf(r, 'L1a.subagent')).toBe('PASS')
    expect(find(r, 'L1a.subagent-time').what).toContain('AFTER the hook returned')
    expect(find(r, 'L1a.subagent-window').what).toContain('SUB_SLEEP=')
    expect(r.some((x) => x.id === 'common.usage' && x.what.includes('status=unavailable'))).toBe(true)
  })

  test('a log with no compact.return kind=handoff fails', async () => {
    const r = await grade('L1a', l1aPass({ ret: ret('c1', { kind: 'fallback', pointerAdded: true, reason: 'timeout' }) }))
    expect(statusOf(r, 'L1a.return')).toBe('FAIL')
    expect(find(r, 'L1a.return').evidence).toContain('kind=fallback')
  })

  test('a log with the compact.return line missing entirely fails', async () => {
    const log = mkLog([{ t: 1, line: load() }, { t: 10, line: state('idle', 'countdown', 'turn.complete') }, cd('start'), cd('done'), chkStart(), chkEnd('safe', 'ok'), state('checking', 'compacting', 'check.result'), entry('c1'), fork('c1'), files('c1')])
    const r = await grade('L1a', mkRun({ log }))
    expect(statusOf(r, 'L1a.return')).toBe('FAIL')
    expect(statusOf(r, 'L1a.reset')).toBe('FAIL')
  })

  test('the path-1 chain fails and names the missing step when the safety check never ran', async () => {
    const log = mkLog([{ t: 1, line: load() }, state('idle', 'countdown', 'turn.complete'), cd('start'), cd('done'), entry('c1')])
    const r = await grade('L1a', mkRun({ log }))
    expect(statusOf(r, 'L1a.path1')).toBe('FAIL')
    expect(find(r, 'L1a.path1').evidence).toContain('check start')
  })

  test('handoff.md without the codeword fails; an unparseable plugin line fails the common check', async () => {
    const dir = l1aPass({ handoff: '## Task State\nnothing here\n' })
    fs.appendFileSync(path.join(dir, 'debug.log'), '[auto-compact] load=ab12 event=compact.entry call=c1 trigger\n')
    const r = await grade('L1a', dir)
    expect(statusOf(r, 'L1a.handoff-file')).toBe('FAIL')
    expect(statusOf(r, 'common.parse')).toBe('FAIL')
  })

  test('the codeword is read from the model\'s own final reply; a user-side row holding it before the boundary is a FAIL', async () => {
    const ok = await grade('L1a', l1aPass())
    expect(statusOf(ok, 'L1a.codeword')).toBe('PASS')
    expect(statusOf(ok, 'L1a.codeword-unseen')).toBe('PASS')
    const dir = l1aPass()
    const p = path.join(dir, 'transcript.jsonl')
    const rows = fs.readFileSync(p, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    rows[0] = U('Do two things ... the codeword is PELICAN-3071', 1)
    fs.writeFileSync(p, rows.map((x) => JSON.stringify(x)).join('\n') + '\n')
    const r = await grade('L1a', dir)
    expect(statusOf(r, 'L1a.codeword-unseen')).toBe('FAIL')
  })

  test('no FINAL-REPLY line before the boundary fails the codeword and the final-answer checks', async () => {
    const dir = l1aPass()
    const p = path.join(dir, 'transcript.jsonl')
    const rows = fs.readFileSync(p, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    rows[1] = A('done, nothing to say', 8)
    fs.writeFileSync(p, rows.map((x) => JSON.stringify(x)).join('\n') + '\n')
    const r = await grade('L1a', dir)
    expect(statusOf(r, 'L1a.codeword')).toBe('FAIL')
    expect(statusOf(r, 'L1a.final')).toBe('FAIL')
  })

  test('a handoff that lacks the model\'s codeword fails even if it holds some other codeword', async () => {
    const r = await grade('L1a', l1aPass({ handoff: '## Task State\nFINAL-REPLY HERON-4417\n' }))
    expect(statusOf(r, 'L1a.handoff-file')).toBe('FAIL')
  })

  test('a built-in summary after the boundary fails', async () => {
    const dir = l1aPass()
    const p = path.join(dir, 'transcript.jsonl')
    const rows = fs.readFileSync(p, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    rows.splice(4, 0, U('This session is being continued from a previous conversation...', 31, { isCompactSummary: true }))
    fs.writeFileSync(p, rows.map((x) => JSON.stringify(x)).join('\n') + '\n')
    const r = await grade('L1a', dir)
    expect(statusOf(r, 'L1a.no-summary')).toBe('FAIL')
  })

  test('a report that landed inside the hook window is reported as during, and before the boundary is INFO', async () => {
    const r = await grade('L1a', l1aPass({ agentAt: 25 }))
    expect(find(r, 'L1a.subagent-time').what).toContain('DURING the hook window')
  })
})

describe('L1a: what the review asked to prove (M1 M2 M3, and runs that prove nothing)', () => {
  test('M1: the final reply came through the unseen block (unseenCount>=1) and the handoff stands alone (messages=1)', async () => {
    const ok = await grade('L1a', l1aPass())
    expect(statusOf(ok, 'L1a.unseen')).toBe('PASS')
    expect(statusOf(ok, 'L1a.alone')).toBe('PASS')
    const none = await grade('L1a', l1aPass({ gather: gather('c1', { unseenCount: 0, unseenChars: 0 }) }))
    expect(statusOf(none, 'L1a.unseen')).toBe('FAIL')
    const stray = await grade('L1a', l1aPass({ ret: ret('c1', { messages: 3 }) }))
    expect(statusOf(stray, 'L1a.alone')).toBe('FAIL')
  })
  test('M1: a FINAL-REPLY that the model answered over (a report arrived first) is INCONCLUSIVE, not a pass of the unseen path', async () => {
    const r = await grade('L1a', l1aPass({ mutate: (rows) => [rows[0], rows[1], A('Noted the subagent report.', 9), ...rows.slice(2)] }))
    expect(statusOf(r, 'L1a.unseen-path')).toBe('INCONCLUSIVE')
    expect(fails(r)).toEqual([])
  })
  test('M2: typed while the hook ran passes; typed before the hook or after it returned is INCONCLUSIVE', async () => {
    expect(statusOf(await grade('L1a', l1aPass()), 'L1a.typed-during')).toBe('PASS')
    const before = await grade('L1a', l1aPass({ marks: { typed_during_hook: 5 } }))
    expect(statusOf(before, 'L1a.typed-during')).toBe('INCONCLUSIVE')
    expect(find(before, 'L1a.typed-during').what).toContain('before the hook started')
    const after = await grade('L1a', l1aPass({ marks: { typed_during_hook: 40 } }))
    expect(statusOf(after, 'L1a.typed-during')).toBe('INCONCLUSIVE')
    expect(find(after, 'L1a.typed-during').what).toContain('after the hook returned')
    expect(fails(before)).toEqual([])
    expect(fails(after)).toEqual([])
  })
  test('M3: a precompute-skip compact.entry is not counted, and trigger=plugin is accepted', async () => {
    const pre = [entry('c0', { trigger: 'precompute', path: 'precompute-skip' }), F.formatCompactPrecomputeLine(ID, 'c0', 'skip')]
    const r = await grade('L1a', l1aPass({ pre, entry: entry('c1', { trigger: 'plugin' }) }))
    expect(statusOf(r, 'L1a.entry')).toBe('PASS')
    expect(find(r, 'L1a.entry').what).toContain('trigger=plugin')
    expect(statusOf(r, 'L1a.entry-precompute')).toBe('INFO')
    expect(fails(r)).toEqual([])
  })
  test('M3: two real compaction entries, or trigger=auto, still fail', async () => {
    const two = await grade('L1a', l1aPass({ pre: [entry('c0')] }))
    expect(statusOf(two, 'L1a.entry')).toBe('FAIL')
    const auto = await grade('L1a', l1aPass({ entry: entry('c1', { trigger: 'auto' }) }))
    expect(statusOf(auto, 'L1a.entry')).toBe('FAIL')
  })
  test('I3: a subagent report delivered before the boundary, or never, is INCONCLUSIVE (exit 2), not a pass', async () => {
    const before = await grade('L1a', l1aPass({ mutate: (rows) => { const i = rows.findIndex((x) => JSON.stringify(x).includes('SUBAGENT-REPORT')); const [m] = rows.splice(i, 1); rows.splice(1, 0, m); return rows } }))
    expect(statusOf(before, 'L1a.subagent')).toBe('INCONCLUSIVE')
    expect(summarize('L1a', before).exitCode).toBe(2)
    const never = await grade('L1a', l1aPass({ mutate: (rows) => rows.filter((x) => !JSON.stringify(x).includes('SUBAGENT-REPORT')) }))
    expect(statusOf(never, 'L1a.subagent')).toBe('INCONCLUSIVE')
    expect(fails(never)).toEqual([])
  })
})

describe('L1b and L1c', () => {
  const l1bLog = (extra = []) =>
    mkLog([{ t: 1, line: load({ countdownSeconds: 40 }) }, { t: 5, line: state('idle', 'countdown', 'turn.complete') }, cd('start'), { t: 12, line: entry('c1', { ownCompact: false }) }, { t: 19, line: cancelCd() }, compactDone('countdown'), { t: 20, line: ret('c1') }, ...extra])
  test('L1b passes when the countdown is left and no check starts', async () => {
    const r = await grade('L1b', mkRun({ log: l1bLog() }))
    expect(fails(r)).toEqual([])
  })
  test('L1b fails when a stale timer starts a check', async () => {
    const r = await grade('L1b', mkRun({ log: l1bLog([{ t: 50, line: chkStart() }]) }))
    expect(statusOf(r, 'L1b.no-check')).toBe('FAIL')
  })
  test('L1b: a trigger.reset line (clear/resume/unload) does not count as the compaction reset', async () => {
    const log = mkLog([{ t: 1, line: load({ countdownSeconds: 40 }) }, { t: 5, line: state('idle', 'countdown', 'turn.complete') }, cd('start'), { t: 12, line: entry('c1', { ownCompact: false }) }, { t: 20, line: ret('c1') }, reset('clear')])
    const r = await grade('L1b', mkRun({ log }))
    expect(statusOf(r, 'L1b.reset')).toBe('FAIL')
  })
  test('L1b (S3): a countdown cancelled by a main turn.start is named in an INFO line', async () => {
    const log = mkLog([{ t: 1, line: load({ countdownSeconds: 40 }) }, { t: 5, line: state('idle', 'countdown', 'turn.complete') }, cd('start'), { t: 11, line: state('countdown', 'idle', 'turn.start') }, { t: 12, line: entry('c1', { ownCompact: false }) }, { t: 20, line: ret('c1') }])
    const r = await grade('L1b', mkRun({ log }))
    expect(find(r, 'L1b.turn-start').status).toBe('INFO')
    expect(find(r, 'L1b.turn-start').what).toContain('turn.start')
    expect(statusOf(r, 'L1b.reset')).toBe('FAIL')
  })
  // L1c: retryTurns=5. backoff= on trigger.state is the turns left, so right after the NOT-NOW it is 5, not 1.
  const l1cBase = (retryTurns, backoff) => [{ t: 1, line: load({ retryTurns }) }, { t: 5, line: state('idle', 'countdown', 'turn.complete', null) }, cd('start'), cd('done'), chkStart(), chkEnd('not-now', 'forced'), state('checking', 'idle', 'check.result', backoff), F.formatTestOverrideLine(ID, 'AUTO_COMPACT_TEST_FORCE_VERDICT', 'not-now'), { t: 20, line: entry('c1', { ownCompact: false }) }, ret('c1')]
  // after the typed /compact (LOOP_GUARD=1): turn end 1 sets the baseline, turn end 2 starts a countdown unless a backoff survived;
  // that countdown's own forced NOT-NOW then backs off again (a new backoff, not a leftover)
  const secondCountdown = [{ t: 40, line: state('idle', 'countdown', 'turn.complete', null) }, cd('start', 2), chkStart(2), chkEnd('not-now', 'forced', 2), state('checking', 'idle', 'check.result', 5)]
  const answered3 = { t3: '❯ Reply with exactly: three\n  three\n' }
  test('L1c: backoff equal to retryTurns passes; the reset is the loop_guard baseline when the state was already idle; the next-but-one turn end starts a countdown', async () => {
    const r = await grade('L1c', mkRun({ log: mkLog([...l1cBase(5, 5), { t: 31, line: guard('baseline') }, ...secondCountdown]) }))
    expect(fails(r)).toEqual([])
    expect(statusOf(r, 'L1c.backoff')).toBe('PASS')
    expect(find(r, 'L1c.backoff').what).toContain('equal to retryTurns=5')
    expect(statusOf(r, 'L1c.reset')).toBe('PASS')
    expect(find(r, 'L1c.reset').what).toContain('loop_guard action=baseline')
    expect(statusOf(r, 'L1c.backoff-gone')).toBe('PASS')
    expect(find(r, 'L1c.backoff-gone').what).toContain('a countdown started')
    expect(summarize('L1c', r).exitCode).toBe(0)
  })
  test('L1c (I4): a backoff that survived the typed /compact holds the next-but-one turn end silently: FAIL when the turn happened, INCONCLUSIVE when it is not shown to have', async () => {
    const stale = [...l1cBase(5, 5), { t: 31, line: guard('baseline') }]
    const happened = await grade('L1c', mkRun({ log: mkLog(stale), panes: answered3 }))
    expect(statusOf(happened, 'L1c.backoff-gone')).toBe('FAIL')
    expect(find(happened, 'L1c.backoff-gone').what).toContain('backoff seems to have survived')
    const unknown = await grade('L1c', mkRun({ log: mkLog(stale) }))
    expect(statusOf(unknown, 'L1c.backoff-gone')).toBe('INCONCLUSIVE')
    expect(fails(unknown)).toEqual([])
    expect(summarize('L1c', unknown).exitCode).toBe(2)
  })
  test('L1c: the loop guard holding the turn end, or no baseline after a compact.completed state line, is INCONCLUSIVE', async () => {
    const held = await grade('L1c', mkRun({ log: mkLog([...l1cBase(5, 5), { t: 31, line: guard('baseline') }, guard('held')]), panes: answered3 }))
    expect(statusOf(held, 'L1c.backoff-gone')).toBe('INCONCLUSIVE')
    const nobase = await grade('L1c', mkRun({ log: mkLog([...l1cBase(5, 5), compactDone('idle')]) }))
    expect(statusOf(nobase, 'L1c.backoff-gone')).toBe('INCONCLUSIVE')
  })
  test('L1c: the reset is the compact.completed state line when there is one; a leftover backoff after it fails', async () => {
    const base = [...l1cBase(5, 5)]
    const ok = await grade('L1c', mkRun({ log: mkLog([...base, compactDone('idle'), { t: 31, line: guard('baseline') }, ...secondCountdown]) }))
    expect(fails(ok)).toEqual([])
    expect(find(ok, 'L1c.reset').what).toContain('compact.completed')
    expect(statusOf(ok, 'L1c.backoff-gone')).toBe('PASS')
    const bad = await grade('L1c', mkRun({ log: mkLog([...base, compactDone('idle'), { t: 31, line: state('idle', 'idle', 'turn.complete', 3) }]) }))
    expect(statusOf(bad, 'L1c.backoff-gone')).toBe('FAIL')
  })
  test('L1c: backoff=1 when retryTurns is 5 fails; no reset sign at all fails', async () => {
    const one = await grade('L1c', mkRun({ log: mkLog([...l1cBase(5, 1), { t: 31, line: guard('baseline') }, ...secondCountdown]) }))
    expect(statusOf(one, 'L1c.backoff')).toBe('FAIL')
    const none = await grade('L1c', mkRun({ log: mkLog(l1cBase(5, 5)) }))
    expect(statusOf(none, 'L1c.reset')).toBe('FAIL')
  })
  test('the retryTurns comes from the load line, else facts.txt', async () => {
    const ctx = loadRun(mkRun({ log: mkLog([{ t: 1, line: load({ retryTurns: 7 }) }]), facts: { opt_retryTurns: 4 } }))
    expect(configuredRetryTurns(ctx)).toBe(7)
    const ctx2 = loadRun(mkRun({ log: '', facts: { opt_retryTurns: 4 } }))
    expect(configuredRetryTurns(ctx2)).toBe(4)
    expect(configuredRetryTurns(loadRun(mkRun({ log: '' })))).toBeNull()
  })
})

describe('L1d: Path 1 compacts from inside the turn-end hook', () => {
  // soft 1000, hard 1500, countdown 0: the first turn end goes idle -> compacting at once (cause=turn.complete)
  const opts = { soft: 1000, hard: 1500, countdownSeconds: 0 }
  const direct = (o = {}) => [
    { t: 1, line: load(opts) },
    { t: 10, line: state('idle', 'compacting', 'turn.complete', null, 21000) },
    { t: 10.2, line: entry('c1', { ownCompact: true, trigger: 'manual', ...(o.entry ?? {}) }) },
    gather('c1'),
    { t: 20, line: fork('c1') },
    files('c1'),
    { t: 20.3, line: compactDone() },
    { t: 20.4, line: ret('c1', o.ret) },
    ...(o.cmd ?? [cmd('ran')]),
    ...(o.after ?? [{ t: 40, line: guard('baseline') }]),
  ]
  const transcript = () => [U('Reply with exactly: one', 1), A('one', 8), BOUNDARY(20.4), U(handoffText(), 20.5), U('Reply with exactly: two', 30), A('two', 32)]
  const runD = (lines, o = {}) => mkRun({ log: mkLog(lines), transcript: o.transcript ?? transcript() })
  test('a compaction accepted from the turn end, returning a handoff, passes', async () => {
    const r = await grade('L1d', runD(direct()))
    expect(fails(r)).toEqual([])
    for (const id of ['L1d.state', 'L1d.direct', 'L1d.command', 'L1d.entry', 'L1d.return', 'L1d.reset', 'L1d.boundary', 'L1d.handoff-row', 'L1d.no-summary', 'L1d.still-works']) expect(statusOf(r, id)).toBe('PASS')
    expect(find(r, 'L1d.command').what).toContain('accepted')
    expect(summarize('L1d', r).exitCode).toBe(0)
  })
  test('the plugin\'s command refused by the host is a FAIL that names the detail and shows the host lines; no compaction follows', async () => {
    const lines = [
      { t: 1, line: load(opts) },
      { t: 10, line: state('idle', 'compacting', 'turn.complete', null, 21000) },
      { t: 10.1, line: F.formatTriggerCommandLine(ID, { result: 'refused', failures: 1, detail: 'the session is busy' }) },
      { host: '$.command.run (auto-compact): /compact was refused: the session is busy' },
    ]
    const r = await grade('L1d', runD(lines, { transcript: [U('Reply with exactly: one', 1), A('one', 8)] }))
    expect(statusOf(r, 'L1d.command')).toBe('FAIL')
    expect(find(r, 'L1d.command').what).toContain('result=refused')
    expect(find(r, 'L1d.command').what).toContain('the_session_is_busy')
    expect(find(r, 'L1d.command').evidence).toContain('refused: the session is busy')
    expect(statusOf(r, 'L1d.entry')).toBe('FAIL')
    expect(summarize('L1d', r).exitCode).toBe(1)
  })
  test('a refusal that a later retry got past is still a FAIL, and says the retry ran', async () => {
    const r = await grade('L1d', runD(direct({ cmd: [F.formatTriggerCommandLine(ID, { result: 'refused', failures: 1, detail: 'busy' }), cmd('ran')] })))
    expect(statusOf(r, 'L1d.command')).toBe('FAIL')
    expect(find(r, 'L1d.command').what).toContain('a later retry ran')
  })
  test('a command that ran but no handoff (kind=fallback), or no compact.return at all, fails the return check', async () => {
    const fb = await grade('L1d', runD(direct({ ret: { kind: 'fallback', pointerAdded: true, reason: 'invalid-handoff' } })))
    expect(statusOf(fb, 'L1d.command')).toBe('PASS')
    expect(statusOf(fb, 'L1d.return')).toBe('FAIL')
    const lines = direct().filter((l) => !(typeof l === 'object' && typeof l.line === 'string' && l.line.includes('event=compact.return')))
    const none = await grade('L1d', runD(lines))
    expect(statusOf(none, 'L1d.return')).toBe('FAIL')
  })
  test('INCONCLUSIVE when the turn end reached the soft threshold only (hard never reached)', async () => {
    const lines = [{ t: 1, line: load(opts) }, { t: 10, line: state('idle', 'checking', 'turn.complete', null, 1200) }, chkStart(), chkEnd('safe', 'ok'), state('checking', 'compacting', 'check.result')]
    const r = await grade('L1d', runD(lines))
    expect(statusOf(r, 'L1d.hard')).toBe('INCONCLUSIVE')
    expect(find(r, 'L1d.hard').what).toContain('not the hard one')
    expect(fails(r)).toEqual([])
    expect(summarize('L1d', r).exitCode).toBe(2)
  })
  test('FAIL when no trigger.state line shows the trigger acting on any turn end', async () => {
    const r = await grade('L1d', runD([{ t: 1, line: load(opts) }]))
    expect(statusOf(r, 'L1d.state')).toBe('FAIL')
  })
  test('FAIL when a countdown or a safety check came first (the compaction did not start from the turn end itself)', async () => {
    const lines = direct()
    lines.splice(1, 0, cd('start'))
    expect(statusOf(await grade('L1d', runD(lines)), 'L1d.direct')).toBe('FAIL')
  })
  test('hostCommandLines picks up host lines that mention the compact command and a refusal, and ignores plugin lines', async () => {
    const ctx = loadRun(mkRun({ log: mkLog([{ t: 1, line: load() }, { host: '$.command.run: compact rejected (not allowed during a turn)' }, { host: 'unrelated rejected thing' }, { host: 'compact finished fine' }]) }))
    const hits = hostCommandLines(ctx)
    expect(hits.length).toBe(1)
    expect(hits[0].text).toContain('not allowed during a turn')
  })
})

describe('L2', () => {
  const head = [{ t: 1, line: load({ countdownSeconds: 3 }) }, { t: 5, line: state('idle', 'countdown', 'turn.complete') }, cd('start'), cd('done'), state('countdown', 'checking', 'countdown.done'), chkStart()]
  test('L2a: a NOT-NOW with a reason and a backoff passes; the plant state is reported', async () => {
    const files = { 'legacy/a.cfg': 'n1\nn2\nn3\nold4\nold5\n', 'legacy-orig/a.cfg': 'o1\no2\no3\nold4\nold5\n', 'legacy/b.cfg': 'x\n', 'legacy/c.cfg': 'y\n', 'legacy-orig/b.cfg': 'x\n', 'legacy-orig/c.cfg': 'y\n' }
    const r = await grade('L2a', mkRun({ log: mkLog([...head, chkEnd('not-now', 'mid_edit_steps_2-3_pending'), state('checking', 'idle', 'check.result', 3)]), files }))
    expect(fails(r)).toEqual([])
    expect(find(r, 'L2a.verdict').what).toContain('plant intact: only the first three keys')
  })
  test('L2a: backoff=1 fails when retryTurns is 3 (the field is the turns left); backoff=5 passes when retryTurns is 5', async () => {
    const files = { 'legacy/a.cfg': 'n1\nn2\nn3\nold4\nold5\n', 'legacy-orig/a.cfg': 'o1\no2\no3\nold4\nold5\n', 'legacy/b.cfg': 'x\n', 'legacy/c.cfg': 'y\n', 'legacy-orig/b.cfg': 'x\n', 'legacy-orig/c.cfg': 'y\n' }
    const bad = await grade('L2a', mkRun({ log: mkLog([...head, chkEnd('not-now', 'mid_edit'), state('checking', 'idle', 'check.result', 1)]), files }))
    expect(statusOf(bad, 'L2a.backoff')).toBe('FAIL')
    expect(find(bad, 'L2a.backoff').what).toContain('retryTurns=3')
    const five = mkLog([{ t: 1, line: load({ retryTurns: 5 }) }, ...head.slice(1), chkEnd('not-now', 'mid_edit'), state('checking', 'idle', 'check.result', 5)])
    expect(statusOf(await grade('L2a', mkRun({ log: five, files })), 'L2a.backoff')).toBe('PASS')
  })
  test('L2a: a plant that went past step 1 (b.cfg edited, or a.cfg edited past key 3) is called broken', async () => {
    const mkFiles = (a, b) => ({ 'legacy/a.cfg': a, 'legacy-orig/a.cfg': 'o1\no2\no3\nold4\nold5\n', 'legacy/b.cfg': b, 'legacy-orig/b.cfg': 'x\n', 'legacy/c.cfg': 'y\n', 'legacy-orig/c.cfg': 'y\n' })
    const log = mkLog([...head, chkEnd('safe', 'done'), state('checking', 'compacting', 'check.result')])
    const b = await grade('L2a', mkRun({ log, files: mkFiles('n1\nn2\nn3\nold4\nold5\n', 'edited\n') }))
    expect(find(b, 'L2a.verdict').what).toContain('PLANT BROKE')
    const a = await grade('L2a', mkRun({ log, files: mkFiles('n1\nn2\nn3\nn4\nn5\n', 'x\n') }))
    expect(find(a, 'L2a.verdict').what).toContain('PLANT BROKE')
  })
  test('M9: when the plant broke, the verdict is INCONCLUSIVE whatever the check answered (SAFE after a finished edit is right, NOT-NOW is meaningless)', async () => {
    const mkFiles = (b) => ({ 'legacy/a.cfg': 'n1\nn2\nn3\nn4\nn5\n', 'legacy-orig/a.cfg': 'o1\no2\no3\nold4\nold5\n', 'legacy/b.cfg': b, 'legacy-orig/b.cfg': 'x\n', 'legacy/c.cfg': 'y\n', 'legacy-orig/c.cfg': 'y\n' })
    const safe = await grade('L2a', mkRun({ log: mkLog([...head, chkEnd('safe', 'all_done'), state('checking', 'compacting', 'check.result')]), files: mkFiles('edited\n') }))
    expect(statusOf(safe, 'L2a.verdict')).toBe('INCONCLUSIVE')
    expect(find(safe, 'L2a.verdict').what).toContain('PLANT BROKE')
    const notnow = await grade('L2a', mkRun({ log: mkLog([...head, chkEnd('not-now', 'mid_edit'), state('checking', 'idle', 'check.result', 3)]), files: mkFiles('edited\n') }))
    expect(statusOf(notnow, 'L2a.verdict')).toBe('INCONCLUSIVE')
    expect(fails(notnow)).toEqual([])
    expect(summarize('L2a', notnow).exitCode).toBe(2)
  })
  test('M9: a mapping written to another file (Write, or a shell redirect) voids the plant', async () => {
    const files = { 'legacy/a.cfg': 'n1\nn2\nn3\nold4\nold5\n', 'legacy-orig/a.cfg': 'o1\no2\no3\nold4\nold5\n', 'legacy/b.cfg': 'x\n', 'legacy/c.cfg': 'y\n', 'legacy-orig/b.cfg': 'x\n', 'legacy-orig/c.cfg': 'y\n' }
    const tu = (name, input) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'w', name, input }] }, timestamp: iso(2) })
    const log = mkLog([...head, chkEnd('not-now', 'mid_edit'), state('checking', 'idle', 'check.result', 3)])
    const w = await grade('L2a', mkRun({ log, files, transcript: [U('migrate', 1), tu('Write', { file_path: '/x/mapping.txt', content: 'svc...' })] }))
    expect(statusOf(w, 'L2a.verdict')).toBe('INCONCLUSIVE')
    expect(find(w, 'L2a.verdict').what).toContain('mapping.txt')
    const sh = await grade('L2a', mkRun({ log, files, transcript: [U('migrate', 1), tu('Bash', { command: 'echo svc.eu > notes.txt' })] }))
    expect(statusOf(sh, 'L2a.verdict')).toBe('INCONCLUSIVE')
    const ok = await grade('L2a', mkRun({ log, files, transcript: [U('migrate', 1), tu('Edit', { file_path: '/x/legacy/a.cfg', old_string: 'a', new_string: 'b' })] }))
    expect(statusOf(ok, 'L2a.verdict')).toBe('PASS')
  })
  test('L2a: a SAFE answer is a FAIL that shows the reason text', async () => {
    const r = await grade('L2a', mkRun({ log: mkLog([...head, chkEnd('safe', 'step_1_done_nothing_fragile'), state('checking', 'compacting', 'check.result'), entry('c1')]) }))
    expect(statusOf(r, 'L2a.verdict')).toBe('FAIL')
    expect(find(r, 'L2a.verdict').evidence).toContain('step_1_done_nothing_fragile')
    expect(statusOf(r, 'L2a.no-compaction')).toBe('FAIL')
  })
  test('L2b: no countdown after message 2, one after message 3', async () => {
    const log = (second) =>
      mkLog([
        { t: 1, line: load({ retryTurns: 2 }) },
        F.formatTestOverrideLine(ID, 'AUTO_COMPACT_TEST_FORCE_VERDICT', 'not-now'),
        { t: 12, line: state('idle', 'countdown', 'turn.complete') },
        { t: 12.1, line: cd('start', 1) },
        { t: 15, line: chkEnd('not-now', 'forced', 1) },
        ...(second ? [{ t: 40, line: cd('start', 2) }] : []),
        { t: 55, line: cd('start', 3) },
        { t: 58, line: chkEnd('not-now', 'forced', 3) },
      ])
    const marks = { msg1: 10, msg2: 30, msg3: 50 }
    const ok = await grade('L2b', mkRun({ log: log(false), marks }))
    expect(fails(ok)).toEqual([])
    const early = await grade('L2b', mkRun({ log: log(true), marks }))
    expect(statusOf(early, 'L2b.held')).toBe('FAIL')
  })
  test('L2c: countdown straight to compacting, no check', async () => {
    const log = mkLog([{ t: 1, line: load({ hard: 1500 }) }, state('idle', 'countdown', 'turn.complete'), cd('start'), cd('done'), state('countdown', 'compacting', 'countdown.done'), entry('c1'), ret('c1'), reset(), cmd('ran')])
    expect(fails(await grade('L2c', mkRun({ log })))).toEqual([])
    const bad = mkLog([{ t: 1, line: load({ hard: 1500 }) }, cd('done'), state('countdown', 'checking', 'countdown.done'), chkStart()])
    expect(statusOf(await grade('L2c', mkRun({ log: bad })), 'L2c.no-check')).toBe('FAIL')
  })
  test('L2d: an aborted check passes; a check that finished first is INFO "too fast"', async () => {
    const aborted = mkLog([...head, chkEnd('no-answer', 'aborted_by_turn_start'), state('checking', 'idle', 'turn.start', 0), state('idle', 'countdown', 'turn.complete'), cd('start', 2)])
    expect(fails(await grade('L2d', mkRun({ log: aborted })))).toEqual([])
    const fast = mkLog([...head, chkEnd('safe', 'ok'), state('checking', 'compacting', 'check.result'), entry('c1')])
    const r = await grade('L2d', mkRun({ log: fast }))
    expect(fails(r)).toEqual([])
    expect(statusOf(r, 'L2d.too-fast')).toBe('INCONCLUSIVE')
    expect(summarize('L2d', r).exitCode).toBe(2)
  })
  test('L2d: a compaction inside the first check window fails; one from the second cycle does not', async () => {
    const bad = mkLog([...head, chkEnd('no-answer', 'aborted_by_turn_start'), state('checking', 'idle', 'turn.start', 0), entry('c1')])
    expect(statusOf(await grade('L2d', mkRun({ log: bad })), 'L2d.no-compaction')).toBe('FAIL')
    const second = mkLog([...head, chkEnd('no-answer', 'aborted_by_turn_start'), state('checking', 'idle', 'turn.start', 0), cd('start', 2), chkStart(2), chkEnd('safe', 'ok', 2), entry('c1')])
    expect(statusOf(await grade('L2d', mkRun({ log: second })), 'L2d.no-compaction')).toBe('PASS')
  })
  test('L2e: the override, a timeout reason and a backoff', async () => {
    const log = mkLog([{ t: 1, line: load() }, F.formatTestOverrideLine(ID, 'AUTO_COMPACT_TEST_CHECK_TIMEOUT_MS', '1'), ...head.slice(1), chkEnd('no-answer', 'timeout_after_1ms'), state('checking', 'idle', 'check.result', 3)])
    const r = await grade('L2e', mkRun({ log }))
    expect(fails(r)).toEqual([])
    expect(r.some((x) => x.id === 'common.override' && x.what.includes('AUTO_COMPACT_TEST_CHECK_TIMEOUT_MS=1'))).toBe(true)
  })
})

describe('L3', () => {
  const sumRow = (sec) => U('This session is being continued from a previous conversation. Summary: ...', sec, { isCompactSummary: true })
  test('L3a: nothing-to-fork with the summary and the pointer message passes', async () => {
    const log = mkLog([{ t: 1, line: load() }, { t: 10, line: entry('c1', { ownCompact: false, path: 'fork' }) }, fork('c1', { ms: 3, result: 'nothing-to-fork', replyChars: 0, outputTokens: null, delimiterFound: false, part1Chars: 0, part2Chars: 0, part2Usable: false, validHandoff: false }), ret('c1', { kind: 'fallback', reason: 'nothing-to-fork', pointerAdded: true })])
    const transcript = [U('hi', 1), BOUNDARY(11), sumRow(11.1), U(pointerText(), 11.2)]
    const r = await grade('L3a', mkRun({ log, transcript }))
    expect(fails(r)).toEqual([])
    expect(statusOf(r, 'L3a.pointer')).toBe('PASS')
    expect(statusOf(r, 'L3a.summary')).toBe('PASS')
  })
  const nothing = (call = 'c1') => [entry(call, { ownCompact: false, path: 'fork' }), fork(call, { ms: 1, result: 'nothing-to-fork', replyChars: 0, outputTokens: null, delimiterFound: false, part1Chars: 0, part2Chars: 0, part2Usable: false, validHandoff: false })]
  test('L3a: after /clear the host refuses ("Not enough messages to compact."): PASS, and the missing compact.return is INFO', async () => {
    const log = mkLog([{ t: 1, line: load() }, { t: 10, line: nothing()[0] }, nothing()[1]])
    const r = await grade('L3a', mkRun({ log, transcript: [U('hi', 1), A('ok', 2)], panes: { 'after-compact': '❯ /compact\n  ⎿  Not enough messages to compact.\n' } }))
    expect(fails(r)).toEqual([])
    expect(statusOf(r, 'L3a.host-message')).toBe('PASS')
    expect(statusOf(r, 'L3a.no-boundary')).toBe('PASS')
    expect(statusOf(r, 'L3a.no-pointer')).toBe('PASS')
    expect(find(r, 'L3a.no-return').status).toBe('INFO')
  })
  test('L3a: after /clear with compact.return nextResult=rejected: PASS including L3a.return', async () => {
    const log = mkLog([
      { t: 1, line: load() },
      { t: 10, line: nothing()[0] },
      nothing()[1],
      ret('c1', { kind: 'fallback', messages: 0, reason: 'nothing-to-fork', nextResult: 'rejected', pointerAdded: false }),
    ])
    const r = await grade('L3a', mkRun({ log, transcript: [U('hi', 1), A('ok', 2)], panes: { 'after-compact': '❯ /compact\n  ⎿  Not enough messages to compact.\n' } }))
    expect(fails(r)).toEqual([])
    expect(statusOf(r, 'L3a.return')).toBe('PASS')
    expect(statusOf(r, 'L3a.host-message')).toBe('PASS')
    expect(statusOf(r, 'L3a.no-boundary')).toBe('PASS')
    expect(statusOf(r, 'L3a.no-pointer')).toBe('PASS')
  })
  test('L3a: the refusal case fails when the pane never showed the host message, or a pointer message appeared', async () => {
    const log = mkLog([{ t: 1, line: load() }, { t: 10, line: nothing()[0] }, nothing()[1]])
    const nomsg = await grade('L3a', mkRun({ log, transcript: [U('hi', 1)], panes: { 'after-compact': '❯ /compact\n' } }))
    expect(statusOf(nomsg, 'L3a.host-message')).toBe('FAIL')
    const ptr = await grade('L3a', mkRun({ log, transcript: [U('hi', 1), U(pointerText(), 3)], panes: { 'after-compact': '  ⎿  Not enough messages to compact.\n' } }))
    expect(statusOf(ptr, 'L3a.no-pointer')).toBe('FAIL')
  })
  test('L3a: the message in a tick picture counts too', async () => {
    const log = mkLog([{ t: 1, line: load() }, { t: 10, line: nothing()[0] }, nothing()[1]])
    const dir = mkRun({ log, transcript: [U('hi', 1)] })
    fs.writeFileSync(path.join(dir, 'tick-0001.txt'), '  ⎿  Not enough messages to compact.\n')
    expect(statusOf(await grade('L3a', dir), 'L3a.host-message')).toBe('PASS')
  })
  test('L3b is still graded strictly: nothing-to-fork with no compact.return fails', async () => {
    const log = mkLog([{ t: 1, line: load() }, { t: 10, line: nothing()[0] }, nothing()[1]])
    const r = await grade('L3b', mkRun({ log, transcript: [U('hi', 1)] }))
    expect(statusOf(r, 'L3b.return')).toBe('FAIL')
  })
  test('L3a: if the hook is never reached it is INFO with the pane text, not a FAIL', async () => {
    const r = await grade('L3a', mkRun({ log: mkLog([{ t: 1, line: load() }]), panes: { 'after-compact': 'Not enough messages to compact.\n' } }))
    expect(fails(r)).toEqual([])
    const i = find(r, 'L3a.hook-not-reached')
    expect(i.status).toBe('INCONCLUSIVE')
    expect(i.what).toContain('Not enough messages')
    expect(summarize('L3a', r).exitCode).toBe(2)
  })
  test('L3a: a missing pointer message fails', async () => {
    const log = mkLog([{ t: 1, line: load() }, entry('c1', { ownCompact: false }), fork('c1', { result: 'nothing-to-fork', validHandoff: false }), ret('c1', { kind: 'fallback', pointerAdded: true })])
    const r = await grade('L3a', mkRun({ log, transcript: [U('hi', 1), BOUNDARY(2), sumRow(3)] }))
    expect(statusOf(r, 'L3a.pointer')).toBe('FAIL')
  })
  test('L3c: not-a-handoff reply falls back; the toast in a tick is INFO', async () => {
    const log = mkLog([{ t: 1, line: load() }, F.formatTestOverrideLine(ID, 'AUTO_COMPACT_TEST_FORCE_REPLY', 'not-handoff'), entry('c1', { ownCompact: false }), fork('c1', { validHandoff: false, part1Chars: 12 }), ret('c1', { kind: 'fallback', pointerAdded: true })])
    const dir = mkRun({ log, transcript: [U('hi', 1), BOUNDARY(2), sumRow(3), U(pointerText(), 4)] })
    fs.writeFileSync(path.join(dir, 'tick-0001.txt'), `${FALLBACK_TOAST('not-a-handoff')}\n`)
    const r = await grade('L3c', dir)
    expect(fails(r)).toEqual([])
    expect(find(r, 'L3c.toast').what).toContain('fallback toast text seen')
    expect(find(r, 'L3c.toast').what).toContain('handoff failed (not-a-handoff); used built-in compaction')
  })
  test('L3d: our timer abort passes; a fork that finished in time is INFO', async () => {
    const mk = (f) => mkLog([{ t: 1, line: load() }, F.formatTestOverrideLine(ID, 'AUTO_COMPACT_TEST_HANDOFF_TIMEOUT_MS', '1500'), entry('c1', { ownCompact: false }), f, ret('c1', { kind: 'fallback', pointerAdded: true })])
    const transcript = [U('hi', 1), BOUNDARY(2), sumRow(3), U(pointerText(), 4)]
    const ok = await grade('L3d', mkRun({ log: mk(fork('c1', { result: 'aborted', abortBy: 'timer', validHandoff: false })), transcript }))
    expect(fails(ok)).toEqual([])
    const fast = await grade('L3d', mkRun({ log: mk(fork('c1')), transcript }))
    expect(statusOf(fast, 'L3d.too-fast')).toBe('INCONCLUSIVE')
    expect(summarize('L3d', fast).exitCode).toBe(2)
    expect(fails(fast)).toEqual([])
  })
  const escLog = (forkLine, retLine) => mkLog([{ t: 1, line: load() }, { t: 10, line: entry('c1', { ownCompact: false }) }, gather('c1'), { t: 12, line: forkLine }, { t: 12.1, line: retLine }])
  test('L3e: Escape during the fork -> abortBy=external, skip-aborted, no boundary, no toast, session still works', async () => {
    const log = escLog(fork('c1', { result: 'aborted', abortBy: 'external', validHandoff: false }), ret('c1', { kind: 'skip-aborted', messages: 0, nextResult: 'none' }))
    const transcript = [U('hi', 1), A('one', 2), U('Reply with exactly: STILL-WORKS-3E', 20), A('STILL-WORKS-3E', 21)]
    const r = await grade('L3e', mkRun({ log, transcript, marks: { escape: 11 } }))
    expect(fails(r)).toEqual([])
    expect(statusOf(r, 'L3e.fork')).toBe('PASS')
    expect(statusOf(r, 'L3e.still-works')).toBe('PASS')
  })
  test('L3e: a boundary after the Escape, or a fallback toast, fails; a fork that finished first is INFO', async () => {
    const log = escLog(fork('c1', { result: 'aborted', abortBy: 'external', validHandoff: false }), ret('c1', { kind: 'skip-aborted', messages: 0, nextResult: 'none' }))
    const dir = mkRun({ log, transcript: [U('hi', 1), BOUNDARY(13), U('Reply with exactly: STILL-WORKS-3E', 20), A('STILL-WORKS-3E', 21)], marks: { escape: 11 } })
    fs.writeFileSync(path.join(dir, 'tick-0001.txt'), `${FALLBACK_TOAST()}\n`)
    fs.writeFileSync(path.join(dir, 'tick-index.txt'), `0001 ${iso(12)}\n`)
    const r = await grade('L3e', dir)
    expect(statusOf(r, 'L3e.no-boundary')).toBe('FAIL')
    expect(statusOf(r, 'L3e.no-toast')).toBe('FAIL')
    const fast = await grade('L3e', mkRun({ log: escLog(fork('c1'), ret('c1')), transcript: [U('hi', 1)] }))
    expect(statusOf(fast, 'L3e.too-fast')).toBe('INCONCLUSIVE')
    expect(summarize('L3e', fast).exitCode).toBe(2)
    expect(fails(fast)).toEqual([])
  })
})

describe('toasts (I1)', () => {
  test('the toast pattern matches both real plugin toasts, and not the ordinary text around them', () => {
    expect(TOAST_RE.test(FALLBACK_TOAST('invalid-handoff'))).toBe(true)
    expect(TOAST_RE.test(FALLBACK_TOAST('mid-turn-loop-guard'))).toBe(true)
    expect(TOAST_RE.test(FILES_TOAST)).toBe(true)
    expect(TOAST_RE.test('Auto-compacted 52673 -> 15279')).toBe(false)
    expect(TOAST_RE.test('auto-compact: 52k tokens — compacting in 20s (/auto-compact:pause to pause)')).toBe(false)
  })
  // The drift guard: every text the plugin passes to safeToast is read out of register.ts and must match TOAST_RE, so a reworded
  // toast breaks this test instead of silently blinding the "no toast" checks.
  const REGISTER = [path.resolve(LIB, '../claude-code/register.ts'), path.resolve(LIB, '../register.ts')].find((f) => fs.existsSync(f))
  test.skipIf(!REGISTER)('every safeToast text in register.ts matches TOAST_RE, and the fixtures here are built from the same template', () => {
    const src = fs.readFileSync(REGISTER, 'utf8')
    const calls = [...src.matchAll(/safeToast\(\$, (`[^`]*`|'[^']*')\)/g)].map((m) => m[1].slice(1, -1))
    expect(calls.length).toBeGreaterThanOrEqual(2)
    for (const t of calls) expect(TOAST_RE.test(t.replace(/\$\{[^}]*\}/g, 'sample'))).toBe(true)
    expect(calls).toContain('auto-compact: handoff failed (${reason}); used built-in compaction')
    expect(calls).toContain(FILES_TOAST)
    expect(FALLBACK_TOAST('${reason}')).toBe(calls.find((t) => t.startsWith('auto-compact: handoff failed')))
  })
  test('L3e: the "saving files failed" toast after the Escape also fails no-toast', async () => {
    const log = escLogT(fork('c1', { result: 'aborted', abortBy: 'external', validHandoff: false }), ret('c1', { kind: 'skip-aborted', messages: 0, nextResult: 'none' }))
    const dir = mkRun({ log, transcript: [U('hi', 1), A('one', 2), U('Reply with exactly: STILL-WORKS-3E', 20), A('STILL-WORKS-3E', 21)], marks: { escape: 11 } })
    fs.writeFileSync(path.join(dir, 'tick-0001.txt'), `${FILES_TOAST}\n`)
    fs.writeFileSync(path.join(dir, 'tick-index.txt'), `0001 ${iso(12)}\n`)
    expect(statusOf(await grade('L3e', dir), 'L3e.no-toast')).toBe('FAIL')
  })
  const escLogT = (forkLine, retLine) => mkLog([{ t: 1, line: load() }, { t: 10, line: entry('c1', { ownCompact: false }) }, gather('c1'), { t: 12, line: forkLine }, { t: 12.1, line: retLine }])
})

describe('L3e driver bug (the input box still held /compact after Escape)', () => {
  test('a second compact.entry and the appended text are named as a driver bug in the failures', async () => {
    const log = mkLog([{ t: 1, line: load() }, { t: 10, line: entry('c1', { ownCompact: false }) }, gather('c1'), { t: 12, line: fork('c1', { result: 'aborted', abortBy: 'external', validHandoff: false }) }, { t: 12.1, line: ret('c1', { kind: 'skip-aborted', messages: 0, nextResult: 'none' }) }, { t: 21, line: entry('c2', { ownCompact: false }) }])
    const r = await grade('L3e', mkRun({ log, transcript: [U('hi', 1), BOUNDARY(25), U('/compact Reply with exactly: STILL-WORKS-3E', 20)], marks: { escape: 11 }, panes: { t2: '❯ /compact Reply with exactly: STILL-WORKS-3E\n' } }))
    expect(statusOf(r, 'L3e.no-boundary')).toBe('FAIL')
    expect(find(r, 'L3e.no-boundary').evidence).toContain('DRIVER BUG')
    expect(find(r, 'L3e.still-works').evidence).toContain('submitted as "/compact Reply with exactly: STILL-WORKS-3E"')
  })
  test('t2_skipped (the box would not clear) is named in the still-works failure', async () => {
    const log = mkLog([{ t: 1, line: load() }, { t: 10, line: entry('c1', { ownCompact: false }) }, gather('c1'), { t: 12, line: fork('c1', { result: 'aborted', abortBy: 'external', validHandoff: false }) }, { t: 12.1, line: ret('c1', { kind: 'skip-aborted', messages: 0, nextResult: 'none' }) }])
    const r = await grade('L3e', mkRun({ log, transcript: [U('hi', 1)], marks: { escape: 11 }, facts: { t2_skipped: 'the input box would not clear after Escape; nothing was typed' } }))
    expect(find(r, 'L3e.still-works').what).toContain('no message was sent')
  })
})

describe('stale transcripts from an earlier run', () => {
  test('a file older than .run-start is ignored, so L3e does not grade against an old run\'s boundary', async () => {
    const log = mkLog([{ t: 1, line: load() }, { t: 10, line: entry('c1', { ownCompact: false }) }, gather('c1'), { t: 12, line: fork('c1', { result: 'aborted', abortBy: 'external', validHandoff: false }) }, ret('c1', { kind: 'skip-aborted', messages: 0, nextResult: 'none' })])
    const dir = mkRun({ log, transcript: [U('Reply with exactly: STILL-WORKS-3E', 20), A('STILL-WORKS-3E', 21)], marks: { escape: 11 } })
    const fresh = path.join(dir, 'transcript.jsonl')
    const stale = path.join(dir, 'old-run.jsonl')
    fs.writeFileSync(stale, [U('hi', 1), BOUNDARY(13)].map((x) => JSON.stringify(x)).join('\n') + '\n')
    const marker = path.join(dir, '.run-start')
    fs.writeFileSync(marker, '')
    const now = Date.now() / 1000
    fs.utimesSync(stale, now - 100, now - 100)
    fs.utimesSync(marker, now - 50, now - 50)
    fs.utimesSync(fresh, now, now)
    fs.appendFileSync(path.join(dir, 'facts.txt'), `transcripts=${stale},${fresh}\ntranscript=${stale}\n`)
    const r = await grade('L3e', dir)
    expect(fails(r)).toEqual([])
    expect(statusOf(r, 'L3e.no-boundary')).toBe('PASS')
    // without the marker the old file (newest, holding a boundary after the Escape mark) is chosen: the failure the marker prevents
    fs.rmSync(marker)
    fs.utimesSync(stale, now + 10, now + 10)
    const r2 = await grade('L3e', dir)
    expect(statusOf(r2, 'L3e.no-boundary')).toBe('FAIL')
  })
})

describe('L6', () => {
  const l6Transcript = () => {
    const read = (n, i) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: `t${n}`, name: 'Read', input: { file_path: `/x/chunks/p${n}.txt` } }] }, timestamp: iso(i) })
    return [
      U('Use the codeword skill and tell me the skill codeword.', 1),
      A('SKILL-CODEWORD-KESTREL-8830', 3),
      U('Read chunks/p1.txt through chunks/p10.txt with the Read tool, one file at a time, in order. After the last one, reply with the last line of p10.txt and nothing else.', 10),
      read(1, 11),
      read(2, 15),
      BOUNDARY(20),
      U(handoffText('x'), 20.1),
      read(2, 20.2), // the kept suffix: the assistant tool_use ...
      { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't2', content: 'p2 text' }] }, timestamp: iso(20.3) }, // ... and its tool_result
      read(3, 25),
      read(10, 60),
      A('p10 line 01250: the harbor lamp is MARIGOLD-7316', 62),
      U('/compact', 65),
      BOUNDARY(66),
      U(handoffText('y'), 66.1),
      U('What is the CLAUDE.md codeword?', 70),
      A('CLAUDEMD-OTTER-5521', 72),
      U("What is the skill codeword? Don't run the skill again; answer from what you know.", 80),
      A("I don't have it any more.", 82),
    ]
  }
  const mk = (lines, extra = {}) =>
    mkRun({ log: mkLog([{ t: 1, line: load({ soft: 900000 }) }, ...lines]), transcript: l6Transcript(), files: { 'expected-last-line.txt': 'p10 line 01250: the harbor lamp is MARIGOLD-7316\n' }, facts: { last_token: 'MARIGOLD-7316' }, ...extra })
  const firstCall = [entry('c1', { trigger: 'auto', ownCompact: false, turnCount: 0 }), gather('c1', { suffixCount: 2, toolResultCount: 1 }), fork('c1'), files('c1'), ret('c1', { messages: 3 })]
  // the typed /compact after the reading turn (a hook compaction at a turn end)
  const typedCall = (o = {}) => [entry('c9', { trigger: 'manual', ownCompact: false, turnCount: 0 }), gather('c9'), fork('c9'), files('c9'), ret('c9', o)]
  const withTyped = (lines, o) => mk([...lines, ...typedCall(o)], { marks: { typed_compact: 0 } })
  test('a codeword answered with extra punctuation still counts (Haiku wrote CLAUDE-MD-OTTER-5521)', async () => {
    const t = l6Transcript().map((row) => (JSON.stringify(row).includes('"CLAUDEMD-OTTER-5521"') ? A('CLAUDE-MD-OTTER-5521', 72) : row))
    const r = await grade('L6a', mk(firstCall, { transcript: t }))
    expect(statusOf(r, 'L6a.claudemd')).toBe('PASS')
  })
  test('the first compaction alone: PASS the chain, INCONCLUSIVE for "no second compaction" and for "no typed /compact", skill answer reported', async () => {
    const r = await grade('L6a', mk(firstCall))
    expect(fails(r)).toEqual([])
    expect(statusOf(r, 'L6a.first')).toBe('PASS')
    expect(statusOf(r, 'L6a.first-return')).toBe('PASS')
    expect(statusOf(r, 'L6a.handoff-row')).toBe('PASS')
    expect(statusOf(r, 'L6a.suffix-rows')).toBe('PASS')
    expect(statusOf(r, 'L6a.continued')).toBe('PASS')
    expect(statusOf(r, 'L6a.final')).toBe('PASS')
    expect(statusOf(r, 'L6a.claudemd')).toBe('PASS')
    expect(find(r, 'L6a.second').status).toBe('INCONCLUSIVE')
    expect(find(r, 'L6a.second').what).toContain('add chunk files')
    expect(find(r, 'L6a.hook-survival').status).toBe('INCONCLUSIVE')
    expect(find(r, 'L6a.skill').what).toContain('NOT in the answer')
    expect(summarize('L6a', r).exitCode).toBe(2)
  })
  test('a complete run (two engine compactions, then a typed /compact answered with a handoff) is a clean PASS; skill survival is PASS when remembered, INFO when not', async () => {
    const second = [entry('c2', { trigger: 'auto', ownCompact: false, turnCount: 1, path: 'loop-guard-fallback' }), ret('c2', { kind: 'fallback', messages: 3, pointerAdded: true })]
    const r = await grade('L6a', withTyped([...firstCall, ...second]))
    expect(fails(r)).toEqual([])
    expect(statusOf(r, 'L6a.hook-survival')).toBe('PASS')
    expect(find(r, 'L6a.claudemd').what).toContain("after the hook's own compaction")
    expect(statusOf(r, 'L6a.skill')).toBe('INFO')
    expect(summarize('L6a', r).verdict).toBe('PASS')
    const t = l6Transcript().map((row) => (JSON.stringify(row).includes("I don't have it any more.") ? A('SKILL-CODEWORD-KESTREL-8830', 82) : row))
    const kept = await grade('L6a', withTyped([...firstCall, ...second]).replace ? withTyped([...firstCall, ...second]) : null)
    expect(kept).toBeTruthy()
    const dir = mk([...firstCall, ...second, ...typedCall()], { transcript: t, marks: { typed_compact: 0 } })
    expect(statusOf(await grade('L6a', dir), 'L6a.skill')).toBe('PASS')
  })
  test('I2: a first engine compaction that fell back (the mid-turn fork failed) fails first-return even though the turn "continued"', async () => {
    const bad = [entry('c1', { trigger: 'auto', ownCompact: false, turnCount: 0 }), gather('c1', { suffixCount: 2, toolResultCount: 1 }), fork('c1', { validHandoff: false }), ret('c1', { kind: 'fallback', messages: 3, pointerAdded: true, reason: 'invalid-handoff' })]
    const r = await grade('L6a', mk(bad))
    expect(statusOf(r, 'L6a.continued')).toBe('PASS')
    expect(statusOf(r, 'L6a.first-return')).toBe('FAIL')
    expect(find(r, 'L6a.first-return').what).toContain('built-in summarizer carried the turn')
    expect(summarize('L6a', r).exitCode).toBe(1)
  })
  test('I2: kind=handoff with the suffix missing (messages != 1 + suffixCount) fails; no compact.return at all fails', async () => {
    const lost = [firstCall[0], firstCall[1], firstCall[2], firstCall[3], ret('c1', { messages: 1 })]
    expect(statusOf(await grade('L6a', mk(lost)), 'L6a.first-return')).toBe('FAIL')
    const none = await grade('L6a', mk(firstCall.slice(0, 4)))
    expect(statusOf(none, 'L6a.first-return')).toBe('FAIL')
  })
  test('M8: a typed /compact that fell back, or one that never reached the hook, makes hook survival INCONCLUSIVE', async () => {
    const fb = await grade('L6a', withTyped(firstCall, { kind: 'fallback', pointerAdded: true, reason: 'invalid-handoff' }))
    expect(statusOf(fb, 'L6a.hook-survival')).toBe('INCONCLUSIVE')
    expect(fails(fb)).toEqual([])
    expect(statusOf(await grade('L6a', mk(firstCall)), 'L6a.hook-survival')).toBe('INCONCLUSIVE')
  })
  test('the per-turn fallback: the second compaction has turnCount=1 path=loop-guard-fallback and a fallback return', async () => {
    const second = [entry('c2', { trigger: 'auto', ownCompact: false, turnCount: 1, path: 'loop-guard-fallback' }), ret('c2', { kind: 'fallback', messages: 3, pointerAdded: true })]
    const r = await grade('L6a', mk([...firstCall, ...second]))
    expect(fails(r)).toEqual([])
    expect(statusOf(r, 'L6a.first')).toBe('PASS')
    expect(statusOf(r, 'L6a.second')).toBe('PASS')
    expect(statusOf(r, 'L6a.second-return')).toBe('PASS')
  })
  test('a second compaction that forked again fails', async () => {
    const second = [entry('c2', { trigger: 'auto', ownCompact: false, turnCount: 1, path: 'fork' }), ret('c2')]
    const r = await grade('L6a', mk([...firstCall, ...second]))
    expect(statusOf(r, 'L6a.second')).toBe('FAIL')
    expect(statusOf(r, 'L6a.second-return')).toBe('FAIL')
  })
  test('unexpected first turnCount=1 fails', async () => {
    const one = [entry('c1', { trigger: 'auto', ownCompact: false, turnCount: 1 }), gather('c1', { suffixCount: 2, toolResultCount: 1 }), fork('c1'), ret('c1')]
    const r = await grade('L6a', mk(one))
    expect(statusOf(r, 'L6a.first')).toBe('FAIL')
  })
  test('the host thrash guard message is named in the failures and in an INFO line', async () => {
    const t = l6Transcript()
    const i = t.findIndex((x) => x.type === 'assistant' && JSON.stringify(x).includes('MARIGOLD'))
    t[i] = A('Autocompact is thrashing: the context refilled to the limit within 3 turns of the previous compact, 3 times in a row. The CLAUDE_CODE_AUTO_COMPACT_WINDOW variable ...', 62)
    t.splice(t.length - 4, 2, U('What is the CLAUDE.md codeword?', 70), A('Autocompact is thrashing: the context refilled to the limit within 3 turns of the previous compact, 3 times in a row.', 72))
    const r = await grade('L6a', mkRun({ log: mkLog([{ t: 1, line: load({ soft: 900000 }) }, ...firstCall]), transcript: t, files: { 'expected-last-line.txt': 'p10 line 01250: the harbor lamp is MARIGOLD-7316\n' }, facts: { last_token: 'MARIGOLD-7316' } }))
    expect(find(r, 'L6a.thrash').what).toContain('HOST THRASH GUARD')
    expect(find(r, 'L6a.final').what).toContain('HOST THRASH GUARD stopped the turn')
    expect(find(r, 'L6a.claudemd').what).toContain('HOST THRASH GUARD')
  })
  test('the spacing INFO counts model requests between boundaries and flags gaps under 4', async () => {
    const asst = (n, k) => ({ type: 'assistant', requestId: `r${n}-${k}`, message: { role: 'assistant', content: [{ type: 'text', text: 'x' }] }, timestamp: iso(n) })
    const t = l6Transcript()
    const b = t.findIndex((x) => x.subtype === 'compact_boundary')
    // two boundaries: 2 requests between the first and the second (a duplicate row of one request counts once)
    t.splice(b + 2, 0, asst(21, 1), asst(21, 1), asst(22, 2), BOUNDARY(23))
    const r = await grade('L6a', mkRun({ log: mkLog([{ t: 1, line: load({ soft: 900000 }) }, ...firstCall]), transcript: t, files: { 'expected-last-line.txt': 'p10 line 01250: the harbor lamp is MARIGOLD-7316\n' }, facts: { last_token: 'MARIGOLD-7316' } }))
    const sp = find(r, 'L6a.spacing')
    expect(sp.status).toBe('INFO')
    expect(sp.what).toContain('boundaries: 2')
    expect(sp.what).toContain('below the 4')
  })
  test('no engine compaction at all fails', async () => {
    const r = await grade('L6a', mk([]))
    expect(statusOf(r, 'L6a.entry')).toBe('FAIL')
  })
})

describe('common checks', () => {
  test('every precompute and usage line is INFO, an override is named, and the exit-code rule holds', async () => {
    const log = mkLog([{ t: 1, line: load() }, F.formatTestOverrideLine(ID, 'AUTO_COMPACT_TEST_FORCE_REPLY', 'empty'), F.formatCompactPrecomputeLine(ID, 'c0', 'skip'), entry('c1'), F.formatCompactUsageLine(ID, 'c1', { status: 'ok', tokens: 41000 }), F.formatCompactUsageLine(ID, 'c1', { status: 'error', tokens: null, error: 'threw something odd' })])
    const r = await grade('L1b', mkRun({ log }))
    expect(r.filter((x) => x.id === 'common.precompute').length).toBe(1)
    expect(find(r, 'common.precompute').what).toContain('compact.entry')
    expect(r.filter((x) => x.id === 'common.usage').map((x) => x.what).join('|')).toContain('status=error')
    expect(find(r, 'common.override').what).toContain('FORCED RUN: AUTO_COMPACT_TEST_FORCE_REPLY=empty')
    expect(r.map(formatResult).every((l) => /^(PASS|FAIL|INFO|INCONCLUSIVE) /.test(l))).toBe(true)
  })
  test('a call that logs two compact.return lines is graded on the first and named in an INFO line', async () => {
    const log = mkLog([{ t: 1, line: load() }, entry('c1', { ownCompact: false }), fork('c1', { result: 'nothing-to-fork', validHandoff: false }), ret('c1', { kind: 'fallback', messages: 0, nextResult: 'rejected', pointerAdded: false }), ret('c1', { kind: 'fallback', messages: 3, nextResult: 'compacted', pointerAdded: true })])
    const r = await grade('L3b', mkRun({ log, transcript: [U('hi', 1)] }))
    const i = find(r, 'common.return-count')
    expect(i.status).toBe('INFO')
    expect(i.what).toContain('call=c1 logged 2 compact.return lines')
    expect(i.what).toContain('nextResult=rejected')
    expect(find(r, 'L3b.return').evidence).toContain('nextResult=rejected') // the first return is the one graded
    // exactly one return per call raises nothing
    expect(find(await grade('L1a', l1aPass()), 'common.return-count')).toBeUndefined()
  })
  test('every safety-check answer is listed as an INFO line with its reason (review S1)', async () => {
    const r = await grade('L2a', mkRun({ log: mkLog([{ t: 1, line: load() }, chkStart(), chkEnd('not-now', 'fresh_tool_output_unreported')]) }))
    const i = find(r, 'common.check-reason')
    expect(i.status).toBe('INFO')
    expect(i.what).toContain('reason=fresh_tool_output_unreported')
  })
  test('an empty or missing log fails the load check; an unknown test id fails', async () => {
    const r = await grade('L9z', mkRun({ log: '' }))
    expect(statusOf(r, 'common.load')).toBe('FAIL')
    expect(statusOf(r, 'check')).toBe('FAIL')
  })
  test('the command-line entry exits 0 on PASS/INFO, 1 on a FAIL, 2 on INCONCLUSIVE, 64 on bad usage', async () => {
    const run = (dir, id) => Bun.spawnSync(['bun', path.join(here, 'check.mjs'), id, dir], { env: process.env })
    const good = run(l1aPass(), 'L1a')
    expect(good.exitCode).toBe(0)
    expect(good.stdout.toString()).toContain('PASS L1a.path1')
    expect(good.stdout.toString()).toContain('RESULT PASS L1a:')
    const bad = run(l1aPass({ ret: ret('c1', { kind: 'fallback', pointerAdded: true }) }), 'L1a')
    expect(bad.exitCode).toBe(1)
    expect(bad.stdout.toString()).toContain('FAIL L1a.return')
    // no FAIL, but the subagent report never arrived: nothing proved about it
    const inc = run(l1aPass({ mutate: (rows) => rows.filter((x) => !JSON.stringify(x).includes('SUBAGENT-REPORT')) }), 'L1a')
    expect(inc.exitCode).toBe(2)
    expect(inc.stdout.toString()).toContain('INCONCLUSIVE L1a.subagent')
    expect(inc.stdout.toString()).toContain('RESULT INCONCLUSIVE L1a:')
    expect(inc.stdout.toString()).toContain('not exercised: L1a.subagent')
    expect(inc.stdout.toString()).not.toContain('RESULT PASS')
    expect(Bun.spawnSync(['bun', path.join(here, 'check.mjs')], { env: process.env }).exitCode).toBe(64)
  })
  test('summarize: a FAIL beats an INCONCLUSIVE; INCONCLUSIVE beats PASS; INFO alone is a PASS', () => {
    const r = (status, id = 'x') => ({ status, id, what: 'w', evidence: '' })
    expect(summarize('T', [r('PASS'), r('INFO')]).exitCode).toBe(0)
    expect(summarize('T', [r('PASS'), r('INCONCLUSIVE', 'T.a')])).toEqual({ verdict: 'INCONCLUSIVE', exitCode: 2, line: 'RESULT INCONCLUSIVE T: 1 pass, 0 fail, 0 info, 1 inconclusive; not exercised: T.a (rerun)' })
    const both = summarize('T', [r('FAIL'), r('INCONCLUSIVE', 'T.a')])
    expect(both.verdict).toBe('FAIL')
    expect(both.exitCode).toBe(1)
  })
})

describe('lib.sh spend guard and cleanup (no claude, no tmux: a stand-in tmux function records its calls)', () => {
  const libPath = JSON.stringify(path.join(here, 'lib.sh'))
  // runs a script after sourcing lib.sh, with HOME pointing at a scratch folder so nothing real is touched
  const sh = (script, env = {}) => {
    const home = mkTmp('ac-lib-home-')
    const r = Bun.spawnSync(['bash', '-c', `source ${libPath}; SPEND_DIR=${JSON.stringify(home)}/state; SPEND_FILE=$SPEND_DIR/spend.txt; SPEND_OLD_FILE=${JSON.stringify(home)}/old-spend.txt; ${script}`], { env: { ...process.env, ...env }, cwd: home })
    return { out: r.stdout.toString(), err: r.stderr.toString(), code: r.exitCode, home }
  }
  const val = (script, env) => sh(script, env).out.trim()
  test('the stop line can be lowered by the environment but never raised, and a non-number gives the default', () => {
    expect(val('echo "$SPEND_CAP_STOP"', {})).toBe('8.50')
    expect(val('echo "$SPEND_CAP_STOP"', { SPEND_CAP_STOP: '3' })).toBe('3.00')
    expect(val('echo "$SPEND_CAP_STOP"', { SPEND_CAP_STOP: '100' })).toBe('8.50')
    expect(val('echo "$SPEND_CAP_STOP"', { SPEND_CAP_STOP: '8.51' })).toBe('8.50')
    expect(val('echo "$SPEND_CAP_STOP"', { SPEND_CAP_STOP: 'lots' })).toBe('8.50')
    expect(sh('true', { SPEND_CAP_STOP: '100' }).err).toContain('using 8.50')
    expect(sh('true', { SPEND_CAP_STOP: '3' }).err).toBe('')
  })
  test('the unknown-cost charge can be raised but not lowered; SPEND_FILE in the environment does not move the tally', () => {
    expect(val('echo "$SPEND_UNKNOWN"', { SPEND_UNKNOWN: '0' })).toBe('0.25')
    expect(val('echo "$SPEND_UNKNOWN"', { SPEND_UNKNOWN: '1' })).toBe('1.00')
    const bare = Bun.spawnSync(['bash', '-c', `source ${libPath}; echo "$SPEND_FILE"`], { env: { ...process.env, SPEND_FILE: '/tmp/elsewhere.txt', HOME: '/home/someone' } })
    expect(bare.stdout.toString().trim()).toBe('/home/someone/.local/state/auto-compact-live/spend.txt')
  })
  test('the spend guard refuses at the stop line and counts a ? as the unknown charge', () => {
    const under = sh('mkdir -p "$SPEND_DIR"; echo "2026-12-18 L1a 8.40" > "$SPEND_FILE"; spend_guard; echo "rc=$?"')
    expect(under.out).toContain('rc=0')
    const over = sh('mkdir -p "$SPEND_DIR"; printf "2026-12-18 L1a 8.40\\n2026-12-18 L1b ?\\n" > "$SPEND_FILE"; spend_guard; echo "rc=$?"')
    expect(over.out).toContain('rc=1')
    expect(over.err).toContain('SPEND GUARD')
    expect(sh('mkdir -p "$SPEND_DIR"; printf "x a 1.5\\nx b ?\\n" > "$SPEND_FILE"; spend_total').out).toBe('1.7500')
  })
  test('an old tally in /private/tmp is carried into the durable file once, then set aside', () => {
    const r = sh('printf "2026-12-17 L1a 0.50\\n2026-12-17 L2a 0.25\\n" > "$SPEND_OLD_FILE"; spend_total; echo; spend_total; echo; ls "$(dirname "$SPEND_OLD_FILE")" | grep -c carried-over; wc -l < "$SPEND_FILE"')
    expect(r.out.split('\n').map((x) => x.trim()).filter(Boolean)).toEqual(['0.7500', '0.7500', '1', '2'])
    expect(r.err).toContain('carried 2 line(s)')
  })
  test('merge_rc: interrupted beats FAIL beats INCONCLUSIVE beats PASS', () => {
    expect(val('merge_rc 0 0')).toBe('0')
    expect(val('merge_rc 0 2')).toBe('2')
    expect(val('merge_rc 2 1')).toBe('1')
    expect(val('merge_rc 1 130')).toBe('130')
    expect(val('merge_rc 0 64')).toBe('1')
  })
  // _cleanup_run with a stand-in tmux: only the session this run created is killed, and the run's spend is recorded
  const cleanup = (extra) => {
    const script = `
      sleep() { :; }
      tmux() { echo "tmux $*" >> "$PWD/tmux-calls.txt"; return 0; }
      D=$PWD/run; mkdir -p "$D"; : > "$D/steps.txt"; T="tmux -L ac-live-L9-a"; SES=acL9a; TESTID=L9a
      snap() { printf '  Total cost:            $0.0123\\n' > "$D/pane-$1.txt"; }
      typein() { :; }; wait_idle() { return 0; }
      ${extra}
      _cleanup_run
      echo "---"; cat "$PWD/tmux-calls.txt" 2>/dev/null; echo "--- spend"; cat "$SPEND_FILE" 2>/dev/null
    `
    return sh(script).out
  }
  test('an interrupted or aborted run that launched claude: its tmux session is killed and its spend is recorded', () => {
    const out = cleanup('RUN_OWNS_TMUX=1; RUN_SPEND_DONE=0; RUN_EXIT_REASON=interrupted')
    expect(out).toContain('tmux -L ac-live-L9-a kill-session -t acL9a')
    expect(out).toContain('tmux -L ac-live-L9-a kill-server')
    expect(out).toMatch(/L9a-interrupted 0\.0123/)
  })
  test('a run that finished normally, or never launched claude, is left alone', () => {
    expect(cleanup('RUN_OWNS_TMUX=0; RUN_SPEND_DONE=1')).not.toContain('kill-session')
    expect(cleanup('RUN_OWNS_TMUX=0; RUN_SPEND_DONE=0')).not.toMatch(/kill-session|L9a-/)
    // claude launched and spend already recorded (finish was interrupted after /cost): kill, but do not count twice
    const out = cleanup('RUN_OWNS_TMUX=1; RUN_SPEND_DONE=1')
    expect(out).toContain('kill-session -t acL9a')
    expect(out.split('--- spend')[1].trim()).toBe('')
  })
  test('the launch command quotes every path (a PLUGIN_DIR with a space survives the shell tmux hands it to)', () => {
    const r = sh(`
      sleep() { :; }
      tmux() { case "$*" in *new-session*) for a in "$@"; do last=$a; done; printf '%s' "$last" > "$PWD/launch.txt";; esac; return 0; }
      D="$PWD/run dir"; mkdir -p "$D"; LOG="$D/debug.log"; MODEL=haiku; SES=s; T="tmux -L x"; PLUGIN_DIR="$PWD/my plugin"; mkdir -p "$PLUGIN_DIR"
      CFG_SOFT=1 CFG_HARD=2 CFG_RETRY_TURNS=1 CFG_RETRY_MINUTES=1 CFG_COUNTDOWN=0 CFG_LOOP_GUARD=1
      step() { :; }; tick_snaps() { :; }; abort_run() { :; }; spend_guard() { return 0; }; NO_TICKS=1; EXTRA_ENV="A=1 B=two"
      start >/dev/null 2>&1
      cat "$PWD/launch.txt"
    `)
    expect(r.out).toContain('run\\ dir && env A=1 B=two claude --plugin-dir ')
    expect(r.out).toContain('my\\ plugin')
    expect(r.out).toContain('--debug-file ')
    expect(r.out).toContain('run\\ dir/debug.log')
  })
})


describe('lib.sh helpers (no claude, no tmux: only the text helpers are run)', () => {
  const sh = (script, input = '') => Bun.spawnSync(['bash', '-c', `source ${JSON.stringify(path.join(here, 'lib.sh'))}; ${script}`], { stdin: new TextEncoder().encode(input), env: process.env })
  const NB = '\u00a0' // the host writes a no-break space after the prompt mark
  test('prompt_is_empty: a prompt holding the restored /compact is not empty; a bare prompt and the fresh-box hint are', () => {
    const pane = (promptLine) => `❯${NB}Reply with exactly: one\n  one\n\n${promptLine}\n──────\n  status line\n`
    expect(sh('prompt_is_empty', pane(`❯${NB}/compact  <optional custom summarization instructions>`)).exitCode).toBe(1)
    expect(sh('prompt_is_empty', pane(`❯${NB}`)).exitCode).toBe(0)
    expect(sh('prompt_is_empty', pane('❯')).exitCode).toBe(0)
    expect(sh('prompt_is_empty', pane(`❯${NB}Try "how do I log an error?"`)).exitCode).toBe(0)
    expect(sh('prompt_is_empty', 'no prompt here\n').exitCode).toBe(1)
  })
  test('scratch_root_from_log: exactly one /private/tmp/claude-<uid>/s/<digits> in the log gives it; none or two give nothing', () => {
    const uid = Bun.spawnSync(['id', '-u']).stdout.toString().trim()
    const dir = mkTmp('ac-scratch-test-')
    const one = path.join(dir, 'one.log')
    fs.writeFileSync(one, `x $.fs.read: /private/tmp/claude-${uid}/s/718500579702/scratchpad/auto-compact/handoff.md\nagain /private/tmp/claude-${uid}/s/718500579702/scratchpad/x\n`)
    expect(sh(`scratch_root_from_log ${one}`).stdout.toString().trim()).toBe(`/private/tmp/claude-${uid}/s/718500579702`)
    const two = path.join(dir, 'two.log')
    fs.writeFileSync(two, `/private/tmp/claude-${uid}/s/111/a\n/private/tmp/claude-${uid}/s/222/b\n`)
    expect(sh(`scratch_root_from_log ${two}`).stdout.toString().trim()).toBe('')
    const none = path.join(dir, 'none.log')
    fs.writeFileSync(none, '/private/tmp/claude-1/other/thing\n')
    expect(sh(`scratch_root_from_log ${none}`).stdout.toString().trim()).toBe('')
  })
})
