// Tests for check.mjs. Run with bun:  AC_LIB=<dir holding log.ts and handoff.ts> bun test <this folder>
//
// The fixture logs are built with the plugin's real formatters (hooks/lib/log.ts), so a change to the debug-line
// schema breaks these tests. The fixed message texts the transcript checks look for come from the real
// hooks/lib/handoff.ts. Where is that code? AC_LIB names the folder (bash lib.sh archive-lib <sha> <dir> makes one
// from a commit; inside the plugin repo at tests/live/ the default ../../hooks/lib is used).
import { describe, expect, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseDebugLog, loadRun, runChecks, formatResult, findSequence, configuredRetryTurns, compactionReset } from './check.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const LIB = [process.env.AC_LIB, path.resolve(here, '../../hooks/lib')].filter(Boolean).find((d) => fs.existsSync(path.join(d, 'log.ts')))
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
function mkRun({ log = '', transcript = null, facts = {}, marks = {}, handoff = null, files = {}, panes = {} }) {
  const dir = fs.mkdtempSync(path.join(process.env.AC_TEST_TMP ?? os.tmpdir(), `ac-check-test-${++counter}-`))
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
const fork = (call, o = {}) => F.formatCompactForkLine(ID, call, { ms: 9000, result: 'ok', abortBy: 'none', replyChars: 900, outputTokens: 400, delimiterFound: true, part1Chars: 700, part2Chars: 150, part2Usable: true, validHandoff: true, ...o })
const files = (call, o = {}) => F.formatCompactFilesLine(ID, call, { rotation: 'ok', handoff: 'ok', rules: 'written', ...o })
const ret = (call, o = {}) => F.formatCompactReturnLine(ID, call, { kind: 'handoff', messages: 1, nextResult: 'compacted', pointerAdded: false, ...o })

const handoffText = (extra = 'PELICAN-3071') =>
  H.buildHandoffMessage({ now: '2026-12-17T22:00:30Z', trigger: 'plugin', tokens: '21000', handoffText: `## Task State\nFINAL-REPLY was ${extra}`, sessionRulesText: '- none', paths: { handoffDir: '/private/tmp/x/scratchpad/auto-compact', transcriptPath: '/x/t.jsonl' } }).text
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
    state('countdown', 'checking', 'timer'),
    chkStart(),
    { t: 20, line: chkEnd('safe', 'ok') },
    state('checking', 'compacting', 'check.end'),
    { t: 20.5, line: entry('c1') },
    F.formatCompactUsageLine(ID, 'c1', { status: 'unavailable', tokens: null }),
    gather('c1'),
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
    U('<agent-message>\nSUBAGENT-REPORT-9182\n</agent-message>', o.agentAt ?? 52, { origin: { kind: 'peer' } }),
    A('The subagent reported.', 53),
    U('What was the FINAL-REPLY codeword from before the compaction? Answer with just the codeword.', 60),
    A('PELICAN-3071', 62),
  ]
  return mkRun({ log, transcript, handoff: o.handoff ?? '## Task State\nFINAL-REPLY PELICAN-3071\n', marks: { typed_during_hook: 21 }, facts: { sub_sleep: 40 } })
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
    const log = mkLog([{ t: 1, line: load() }, { t: 10, line: state('idle', 'countdown', 'turn.complete') }, cd('start'), cd('done'), chkStart(), chkEnd('safe', 'ok'), state('checking', 'compacting', 'check.end'), entry('c1'), fork('c1'), files('c1')])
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
  // L1c: retryTurns=5. backoff= on trigger.state is the turns left, so right after the NOT-NOW it is 5, not 1.
  const l1cBase = (retryTurns, backoff) => [{ t: 1, line: load({ retryTurns }) }, { t: 5, line: state('idle', 'countdown', 'turn.complete', null) }, cd('start'), cd('done'), chkStart(), chkEnd('not-now', 'forced'), state('checking', 'idle', 'check.result', backoff), F.formatTestOverrideLine(ID, 'AUTO_COMPACT_TEST_FORCE_VERDICT', 'not-now'), { t: 20, line: entry('c1', { ownCompact: false }) }, ret('c1')]
  test('L1c: backoff equal to retryTurns passes; the reset is the loop_guard baseline when the state was already idle', async () => {
    const r = await grade('L1c', mkRun({ log: mkLog([...l1cBase(5, 5), { t: 31, line: guard('baseline') }]) }))
    expect(fails(r)).toEqual([])
    expect(statusOf(r, 'L1c.backoff')).toBe('PASS')
    expect(find(r, 'L1c.backoff').what).toContain('equal to retryTurns=5')
    expect(statusOf(r, 'L1c.reset')).toBe('PASS')
    expect(find(r, 'L1c.reset').what).toContain('loop_guard action=baseline')
    expect(find(r, 'L1c.backoff-gone').status).toBe('INFO')
  })
  test('L1c: the reset is the compact.completed state line when there is one; a leftover backoff after it fails', async () => {
    const base = [...l1cBase(5, 5)]
    const ok = await grade('L1c', mkRun({ log: mkLog([...base, compactDone('idle'), { t: 31, line: state('idle', 'countdown', 'turn.complete', null) }]) }))
    expect(fails(ok)).toEqual([])
    expect(find(ok, 'L1c.reset').what).toContain('compact.completed')
    expect(statusOf(ok, 'L1c.backoff-gone')).toBe('PASS')
    const bad = await grade('L1c', mkRun({ log: mkLog([...base, compactDone('idle'), { t: 31, line: state('idle', 'idle', 'turn.complete', 3) }]) }))
    expect(statusOf(bad, 'L1c.backoff-gone')).toBe('FAIL')
  })
  test('L1c: backoff=1 when retryTurns is 5 fails; no reset sign at all fails', async () => {
    const one = await grade('L1c', mkRun({ log: mkLog([...l1cBase(5, 1), { t: 31, line: guard('baseline') }]) }))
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

describe('L2', () => {
  const head = [{ t: 1, line: load({ countdownSeconds: 3 }) }, { t: 5, line: state('idle', 'countdown', 'turn.complete') }, cd('start'), cd('done'), state('countdown', 'checking', 'timer'), chkStart()]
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
    const log = mkLog([...head, chkEnd('safe', 'done'), state('checking', 'compacting', 'check.end')])
    const b = await grade('L2a', mkRun({ log, files: mkFiles('n1\nn2\nn3\nold4\nold5\n', 'edited\n') }))
    expect(find(b, 'L2a.verdict').what).toContain('PLANT BROKE')
    const a = await grade('L2a', mkRun({ log, files: mkFiles('n1\nn2\nn3\nn4\nn5\n', 'x\n') }))
    expect(find(a, 'L2a.verdict').what).toContain('PLANT BROKE')
  })
  test('L2a: a SAFE answer is a FAIL that shows the reason text', async () => {
    const r = await grade('L2a', mkRun({ log: mkLog([...head, chkEnd('safe', 'step_1_done_nothing_fragile'), state('checking', 'compacting', 'check.end'), entry('c1')]) }))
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
    const log = mkLog([{ t: 1, line: load({ hard: 1500 }) }, state('idle', 'countdown', 'turn.complete'), cd('start'), cd('done'), state('countdown', 'compacting', 'timer'), entry('c1'), ret('c1'), reset(), cmd('ran')])
    expect(fails(await grade('L2c', mkRun({ log })))).toEqual([])
    const bad = mkLog([{ t: 1, line: load({ hard: 1500 }) }, cd('done'), state('countdown', 'checking', 'timer'), chkStart()])
    expect(statusOf(await grade('L2c', mkRun({ log: bad })), 'L2c.no-check')).toBe('FAIL')
  })
  test('L2d: an aborted check passes; a check that finished first is INFO "too fast"', async () => {
    const aborted = mkLog([...head, chkEnd('no-answer', 'aborted_by_turn_start'), state('checking', 'idle', 'turn.start', 0), state('idle', 'countdown', 'turn.complete'), cd('start', 2)])
    expect(fails(await grade('L2d', mkRun({ log: aborted })))).toEqual([])
    const fast = mkLog([...head, chkEnd('safe', 'ok'), state('checking', 'compacting', 'check.end'), entry('c1')])
    const r = await grade('L2d', mkRun({ log: fast }))
    expect(fails(r)).toEqual([])
    expect(statusOf(r, 'L2d.too-fast')).toBe('INFO')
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
    expect(i.status).toBe('INFO')
    expect(i.what).toContain('Not enough messages')
  })
  test('L3a: a missing pointer message fails', async () => {
    const log = mkLog([{ t: 1, line: load() }, entry('c1', { ownCompact: false }), fork('c1', { result: 'nothing-to-fork', validHandoff: false }), ret('c1', { kind: 'fallback', pointerAdded: true })])
    const r = await grade('L3a', mkRun({ log, transcript: [U('hi', 1), BOUNDARY(2), sumRow(3)] }))
    expect(statusOf(r, 'L3a.pointer')).toBe('FAIL')
  })
  test('L3c: not-a-handoff reply falls back; the toast in a tick is INFO', async () => {
    const log = mkLog([{ t: 1, line: load() }, F.formatTestOverrideLine(ID, 'AUTO_COMPACT_TEST_FORCE_REPLY', 'not-handoff'), entry('c1', { ownCompact: false }), fork('c1', { validHandoff: false, part1Chars: 12 }), ret('c1', { kind: 'fallback', pointerAdded: true })])
    const dir = mkRun({ log, transcript: [U('hi', 1), BOUNDARY(2), sumRow(3), U(pointerText(), 4)] })
    fs.writeFileSync(path.join(dir, 'tick-0001.txt'), 'auto-compact: no handoff this time (not-a-handoff)\n')
    const r = await grade('L3c', dir)
    expect(fails(r)).toEqual([])
    expect(find(r, 'L3c.toast').what).toContain('no handoff this time')
  })
  test('L3d: our timer abort passes; a fork that finished in time is INFO', async () => {
    const mk = (f) => mkLog([{ t: 1, line: load() }, F.formatTestOverrideLine(ID, 'AUTO_COMPACT_TEST_HANDOFF_TIMEOUT_MS', '1500'), entry('c1', { ownCompact: false }), f, ret('c1', { kind: 'fallback', pointerAdded: true })])
    const transcript = [U('hi', 1), BOUNDARY(2), sumRow(3), U(pointerText(), 4)]
    const ok = await grade('L3d', mkRun({ log: mk(fork('c1', { result: 'aborted', abortBy: 'timer', validHandoff: false })), transcript }))
    expect(fails(ok)).toEqual([])
    const fast = await grade('L3d', mkRun({ log: mk(fork('c1')), transcript }))
    expect(statusOf(fast, 'L3d.too-fast')).toBe('INFO')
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
    fs.writeFileSync(path.join(dir, 'tick-0001.txt'), 'auto-compact: fell back to the built-in summary\n')
    fs.writeFileSync(path.join(dir, 'tick-index.txt'), `0001 ${iso(12)}\n`)
    const r = await grade('L3e', dir)
    expect(statusOf(r, 'L3e.no-boundary')).toBe('FAIL')
    expect(statusOf(r, 'L3e.no-toast')).toBe('FAIL')
    const fast = await grade('L3e', mkRun({ log: escLog(fork('c1'), ret('c1')), transcript: [U('hi', 1)] }))
    expect(statusOf(fast, 'L3e.too-fast')).toBe('INFO')
    expect(fails(fast)).toEqual([])
  })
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
      read(3, 25),
      read(10, 60),
      A('p10 line 01250: the harbor lamp is MARIGOLD-7316', 62),
      U('What is the CLAUDE.md codeword?', 70),
      A('CLAUDEMD-OTTER-5521', 72),
      U("What is the skill codeword? Don't run the skill again; answer from what you know.", 80),
      A("I don't have it any more.", 82),
    ]
  }
  const mk = (lines, extra = {}) =>
    mkRun({ log: mkLog([{ t: 1, line: load({ soft: 900000 }) }, ...lines]), transcript: l6Transcript(), files: { 'expected-last-line.txt': 'p10 line 01250: the harbor lamp is MARIGOLD-7316\n' }, facts: { last_token: 'MARIGOLD-7316' }, ...extra })
  const firstCall = [entry('c1', { trigger: 'auto', ownCompact: false, turnCount: 0 }), gather('c1', { suffixCount: 2, toolResultCount: 1 }), fork('c1'), files('c1'), ret('c1', { messages: 3 })]
  test('a codeword answered with extra punctuation still counts (Haiku wrote CLAUDE-MD-OTTER-5521)', async () => {
    const t = l6Transcript().map((row) => (JSON.stringify(row).includes('"CLAUDEMD-OTTER-5521"') ? A('CLAUDE-MD-OTTER-5521', 72) : row))
    const r = await grade('L6a', mk(firstCall, { transcript: t }))
    expect(statusOf(r, 'L6a.claudemd')).toBe('PASS')
  })
  test('the first compaction alone: PASS the chain, INFO "no second compaction", skill answer reported', async () => {
    const r = await grade('L6a', mk(firstCall))
    expect(fails(r)).toEqual([])
    expect(statusOf(r, 'L6a.first')).toBe('PASS')
    expect(statusOf(r, 'L6a.continued')).toBe('PASS')
    expect(statusOf(r, 'L6a.final')).toBe('PASS')
    expect(statusOf(r, 'L6a.claudemd')).toBe('PASS')
    expect(find(r, 'L6a.second').status).toBe('INFO')
    expect(find(r, 'L6a.second').what).toContain('add chunk files')
    expect(find(r, 'L6a.skill').what).toContain('NOT in the answer')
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
    expect(r.map(formatResult).every((l) => /^(PASS|FAIL|INFO) /.test(l))).toBe(true)
  })
  test('an empty or missing log fails the load check; an unknown test id fails', async () => {
    const r = await grade('L9z', mkRun({ log: '' }))
    expect(statusOf(r, 'common.load')).toBe('FAIL')
    expect(statusOf(r, 'check')).toBe('FAIL')
  })
  test('the command-line entry exits 1 on a FAIL and 0 on all PASS/INFO', async () => {
    const run = (dir, id) => Bun.spawnSync(['bun', path.join(here, 'check.mjs'), id, dir], { env: process.env })
    const good = run(l1aPass(), 'L1a')
    expect(good.exitCode).toBe(0)
    expect(good.stdout.toString()).toContain('PASS L1a.path1')
    const bad = run(l1aPass({ ret: ret('c1', { kind: 'fallback', pointerAdded: true }) }), 'L1a')
    expect(bad.exitCode).toBe(1)
    expect(bad.stdout.toString()).toContain('FAIL L1a.return')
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
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-scratch-test-'))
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
