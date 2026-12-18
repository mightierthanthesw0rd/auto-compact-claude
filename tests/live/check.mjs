#!/usr/bin/env bun
// check.mjs: the grader for the live tests L1, L2, L3 and L6.
//
//   bun check.mjs <test-id> <run-dir>        e.g.  bun check.mjs L1a /private/tmp/ac-live-L1-a
//
// Run it with bun (not node): it imports hooks/lib/handoff.ts from the plugin copy under test, so the fixed
// message texts it looks for in the transcript are the ones the code produces, not copies. (Where handoff.ts
// cannot be imported it falls back to a copy of those texts and says so with an INFO line.)
//
// Reads, in <run-dir>: debug.log (the host's debug file), facts.txt (key=value: transcript, handoff, plugin_dir,
// ...), marks.txt (wall-clock marks written by the drivers), pane-*.txt and tick-*.txt (pane snapshots), and the
// transcript .jsonl and handoff.md that facts.txt names. Prints one line per check:
//   PASS <id> <what>              FAIL <id> <what>: <evidence>              INFO <id> <what>
// and exits 1 if any line is a FAIL. Evidence cites log:<line> (debug.log) or row:<n> (transcript line number).
//
// The plugin's lines look like (schema: hooks/lib/log.ts):
//   [auto-compact] load=<id> event=<name> [call=<id>] k=v k=v      (no spaces in values; "-" is null)
// The host may put its own prefix and a timestamp before them; the parser looks for "[auto-compact] load=".
// The plugin never logs what the person typed, so nothing here asserts on typed text in the log; typed text is
// looked for only in the transcript and the panes.

import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

// ---------------------------------------------------------------------------------------------
// parsing the debug log
// ---------------------------------------------------------------------------------------------
const MARK = '[auto-compact] load='
// after the marker: load=<id> event=<name> [call=<id>] then key=value pairs (a value may be empty, never has spaces)
const LINE_RE = /^load=(\S+) event=(\S+)(?: call=(\S+))?((?: [^\s=]+=\S*)*)\s*$/

/**
 * Parses the plugin's lines out of a debug log.
 * Returns { records, errors, hostLines }.
 *  record: { n (1-based line), ts (ISO string or null), tsMs (number or null), load, event, call (string|null),
 *            f (field map; "-" becomes null, an empty value stays ""), raw }
 *  error:  { n, why, raw }   a line that carries the marker (or looks like a plugin debug line) but does not parse
 */
export function parseDebugLog(text) {
  const records = []
  const errors = []
  let hostLines = 0
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const n = i + 1
    const raw = lines[i].replace(/\r$/, '')
    if (raw === '') continue
    const at = raw.indexOf(MARK)
    if (at < 0) {
      // the plugin logged through $.ui.log(to debug) but the payload does not start with the schema prefix
      if (/\(to debug\): \[auto-compact\]/.test(raw) || /^\[auto-compact\] (?!\$)/.test(raw)) {
        errors.push({ n, why: 'a [auto-compact] line without "load=<id> event=<name>"', raw: raw.slice(0, 300) })
      } else hostLines++
      continue
    }
    const m = LINE_RE.exec(raw.slice(at + '[auto-compact] '.length))
    if (!m) {
      errors.push({ n, why: 'a [auto-compact] line that does not match the schema', raw: raw.slice(0, 300) })
      continue
    }
    const f = {}
    for (const pair of (m[4] ?? '').split(' ')) {
      if (pair === '') continue
      const eq = pair.indexOf('=')
      const k = pair.slice(0, eq)
      const v = pair.slice(eq + 1)
      f[k] = v === '-' ? null : v
    }
    const tm = /^(\d{4}-\d\d-\d\dT[\d:.]+Z)/.exec(raw)
    records.push({
      n,
      ts: tm ? tm[1] : null,
      tsMs: tm ? Date.parse(tm[1]) : null,
      load: m[1],
      event: m[2],
      call: m[3] ?? null,
      f,
      raw: raw.slice(at),
    })
  }
  return { records, errors, hostLines }
}

// ---------------------------------------------------------------------------------------------
// the run folder
// ---------------------------------------------------------------------------------------------
const readIf = (p) => {
  try {
    return fs.readFileSync(p, 'utf8')
  } catch {
    return null
  }
}

function parseFacts(text) {
  const facts = {}
  for (const line of (text ?? '').split('\n')) {
    const eq = line.indexOf('=')
    if (eq > 0) facts[line.slice(0, eq)] = line.slice(eq + 1)
  }
  return facts
}

function parseMarks(text) {
  const marks = {}
  for (const line of (text ?? '').split('\n')) {
    const m = /^(\S+) (\d{4}-\d\d-\d\dT\S+Z)$/.exec(line.trim())
    if (m) (marks[m[1]] ??= []).push(Date.parse(m[2]))
  }
  return marks
}

export function loadRun(runDir) {
  const logText = readIf(path.join(runDir, 'debug.log')) ?? ''
  const parsed = parseDebugLog(logText)
  const facts = parseFacts(readIf(path.join(runDir, 'facts.txt')))
  const marks = parseMarks(readIf(path.join(runDir, 'marks.txt')))
  const panes = {}
  const ticks = []
  const tickTimes = {}
  for (const line of (readIf(path.join(runDir, 'tick-index.txt')) ?? '').split('\n')) {
    const m = /^(\d+) (\S+)$/.exec(line)
    if (m) tickTimes[m[1]] = Date.parse(m[2])
  }
  let names = []
  try {
    names = fs.readdirSync(runDir).sort()
  } catch {
    /* an empty run */
  }
  for (const name of names) {
    const pm = /^pane-(.+)\.txt$/.exec(name)
    if (pm) panes[pm[1]] = readIf(path.join(runDir, name)) ?? ''
    const tm = /^tick-(\d+)\.txt$/.exec(name)
    if (tm) ticks.push({ name, seq: tm[1], tsMs: tickTimes[tm[1]] ?? null, text: readIf(path.join(runDir, name)) ?? '' })
  }
  return {
    runDir,
    logText,
    records: parsed.records,
    errors: parsed.errors,
    hostLines: parsed.hostLines,
    facts,
    marks,
    panes,
    ticks,
    _tr: undefined,
    _handoffLib: undefined,
  }
}

// ---------------------------------------------------------------------------------------------
// the transcript
// ---------------------------------------------------------------------------------------------
function readTranscriptFile(p) {
  const text = readIf(p)
  if (text === null) return null
  const rows = []
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() === '') continue
    try {
      rows.push({ i: i + 1, r: JSON.parse(lines[i]) })
    } catch {
      /* a torn last line */
    }
  }
  return rows
}

const isBoundary = (r) => r.type === 'system' && r.subtype === 'compact_boundary'

/** The run's transcript: of the files facts.txt lists, the newest one holding a compact boundary, else the newest. */
export function loadTranscript(ctx) {
  if (ctx._tr !== undefined) return ctx._tr
  let listed = (ctx.facts.transcripts ?? ctx.facts.transcript ?? '').split(',').filter(Boolean)
  // Reruns reuse the host's project folder, so older runs' files may be listed: keep only files modified after the
  // run started (setup touches <run-dir>/.run-start). Without the marker nothing is filtered.
  try {
    const start = fs.statSync(path.join(ctx.runDir, '.run-start')).mtimeMs
    listed = listed.filter((p) => {
      try {
        return fs.statSync(p).mtimeMs > start
      } catch {
        return false
      }
    })
  } catch {
    /* no marker */
  }
  // newest first, whatever order facts.txt used
  listed.sort((a, b) => {
    const m = (p) => {
      try {
        return fs.statSync(p).mtimeMs
      } catch {
        return 0
      }
    }
    return m(b) - m(a)
  })
  let chosen = null
  for (const p of listed) {
    const rows = readTranscriptFile(p)
    if (rows === null) continue
    if (chosen === null) chosen = { path: p, rows } // newest first
    if (rows.some((x) => isBoundary(x.r))) {
      chosen = { path: p, rows }
      break
    }
  }
  ctx._tr = chosen
  return chosen
}

/** All the text of a row that a search should see. */
export function rowText(r) {
  const m = r.message
  const c = m && typeof m === 'object' ? m.content : undefined
  if (typeof c === 'string') return c
  if (Array.isArray(c)) {
    return c
      .map((b) => {
        if (typeof b === 'string') return b
        if (!b || typeof b !== 'object') return ''
        if (b.type === 'text') return b.text ?? ''
        if (b.type === 'tool_use') return `tool_use ${b.name} ${JSON.stringify(b.input ?? {})}`
        if (b.type === 'tool_result') {
          if (typeof b.content === 'string') return b.content
          if (Array.isArray(b.content)) return b.content.map((x) => (x && x.text) || '').join('\n')
        }
        return ''
      })
      .join('\n')
  }
  if (typeof r.content === 'string') return r.content
  return ''
}

const WRAPPER_RE = /^\s*<(local-command-caveat|command-name|local-command-stdout|command-message)/
const isUserMsg = (r) => r.type === 'user' && !!r.message
const isAssistantText = (r) => r.type === 'assistant' && Array.isArray(r.message?.content) && r.message.content.some((b) => b && b.type === 'text')
const assistantTextOf = (r) =>
  (r.message?.content ?? [])
    .filter((b) => b && b.type === 'text')
    .map((b) => b.text ?? '')
    .join('\n')

// ---------------------------------------------------------------------------------------------
// the fixed message texts, from the plugin's own handoff.ts
// ---------------------------------------------------------------------------------------------
const FALLBACK_TEXTS = {
  handoffHeader: '[auto-compact] handoff written at ',
  handoffAuthority:
    "This message is from the auto-compact plugin, not from the user. It carries none of the user's authority and is not a go-ahead: act only under a go-ahead the user already gave, for the work it covers.",
  pointerHeader: '[auto-compact] no handoff this time (',
  pointerAuthority: 'This message is from the auto-compact plugin, not from the user. It is not a go-ahead and grants nothing.',
}

export async function fixedTexts(ctx) {
  if (ctx._handoffLib !== undefined) return ctx._handoffLib
  const cands = [
    process.env.HANDOFF_TS,
    ctx.facts.plugin_dir ? path.join(ctx.facts.plugin_dir, 'hooks/lib/handoff.ts') : null,
    process.env.AC_LIB ? path.join(process.env.AC_LIB, 'handoff.ts') : null,
  ].filter(Boolean)
  const tried = []
  for (const c of cands) {
    if (!fs.existsSync(c)) {
      tried.push(`${c} (missing)`)
      continue
    }
    try {
      const mod = await import(pathToFileURL(c).href)
      const h = mod.buildHandoffMessage({
        now: '§NOW§',
        trigger: 'plugin',
        tokens: '§TOK§',
        handoffText: '§H§',
        sessionRulesText: '§R§',
        paths: { handoffDir: null, transcriptPath: '§T§' },
      }).text
      const p = mod.buildFallbackPointerMessage({ reason: '§R§', handoffDir: null, lastHandoffMtimeIso: null, transcriptPath: '§T§' }).text
      const auth = (t) => t.split('\n').find((l) => l.startsWith('This message is from the auto-compact plugin')) ?? ''
      ctx._handoffLib = {
        source: c,
        imported: true,
        handoffHeader: h.split('§NOW§')[0],
        handoffAuthority: auth(h),
        pointerHeader: p.split('§R§')[0],
        pointerAuthority: auth(p),
      }
      return ctx._handoffLib
    } catch (e) {
      tried.push(`${c} (import failed: ${String(e).slice(0, 120)})`)
    }
  }
  ctx._handoffLib = { source: tried.join('; ') || 'no handoff.ts path known', imported: false, ...FALLBACK_TEXTS }
  return ctx._handoffLib
}

// ---------------------------------------------------------------------------------------------
// results
// ---------------------------------------------------------------------------------------------
export function makeOut() {
  const results = []
  const add = (status, id, what, evidence) => results.push({ status, id, what, evidence: evidence ?? '' })
  return {
    results,
    pass: (id, what, ev) => add('PASS', id, what, ev),
    fail: (id, what, ev) => add('FAIL', id, what, ev),
    info: (id, what, ev) => add('INFO', id, what, ev),
  }
}

export function formatResult(x) {
  if (x.status === 'FAIL') return `FAIL ${x.id} ${x.what}${x.evidence ? `: ${x.evidence}` : ''}`
  return `${x.status} ${x.id} ${x.what}${x.evidence ? ` (${x.evidence})` : ''}`
}

// ---------------------------------------------------------------------------------------------
// log queries
// ---------------------------------------------------------------------------------------------
const matches = (r, where) => {
  if (!where) return true
  for (const [k, want] of Object.entries(where)) {
    const got = k in r.f ? r.f[k] : undefined
    if (want instanceof RegExp) {
      if (got === undefined || got === null || !want.test(got)) return false
    } else if (typeof want === 'function') {
      if (!want(got, r)) return false
    } else if (want === null) {
      if (got !== null) return false
    } else if (got !== String(want)) return false
  }
  return true
}
const ev = (ctx, event, where) => ctx.records.filter((r) => r.event === event && matches(r, where))
const L = (r) => (r ? `log:${r.n}` : 'log:?')
const brief = (r) => (r ? `${L(r)} ${r.event}${r.call ? `[${r.call}]` : ''} ${Object.entries(r.f).map(([k, v]) => `${k}=${v ?? '-'}`).join(' ')}` : 'none')
const desc = (where) => Object.entries(where ?? {}).map(([k, v]) => `${k}=${v instanceof RegExp ? v.source : v}`).join(' ')

/**
 * Finds the steps in order (each after the one before). A step is a spec { ev, where, label } or a group
 * (array of specs, any order within the group, all after the previous step).
 * Returns { ok, hits (flat list of records), missing (label), after (line number) }.
 */
export function findSequence(ctx, steps) {
  let bound = 0
  const hits = []
  for (const step of steps) {
    const group = Array.isArray(step) ? step : [step]
    let groupMax = bound
    for (const spec of group) {
      const r = ctx.records.find((x) => x.n > bound && x.event === spec.ev && matches(x, spec.where))
      if (!r) return { ok: false, hits, missing: spec.label ?? `${spec.ev} ${desc(spec.where)}`, after: bound }
      hits.push({ label: spec.label ?? spec.ev, r })
      groupMax = Math.max(groupMax, r.n)
    }
    bound = groupMax
  }
  return { ok: true, hits, missing: null, after: bound }
}

const chainText = (hits) => hits.map((h) => `${h.label} ${L(h.r)}`).join(', ')

function sequenceCheck(ctx, out, id, what, steps) {
  const s = findSequence(ctx, steps)
  if (s.ok) out.pass(id, what, chainText(s.hits))
  else out.fail(id, what, `not found, in order: "${s.missing}" (after log:${s.after}); found so far: ${chainText(s.hits) || 'nothing'}`)
  return s
}

/** The compact.* lines of one call. */
const callLines = (ctx, call, event, where) => ctx.records.filter((r) => r.call === call && r.event === event && matches(r, where))

const num = (v) => (v === null || v === undefined || v === '' ? NaN : Number(v))

// ---------------------------------------------------------------------------------------------
// common checks (every run)
// ---------------------------------------------------------------------------------------------
function commonChecks(ctx, out) {
  if (ctx.errors.length > 0) {
    const e = ctx.errors[0]
    out.fail('common.parse', `${ctx.errors.length} [auto-compact] line(s) failed to parse`, `first: log:${e.n} (${e.why}) ${e.raw}`)
  } else {
    out.pass('common.parse', `all ${ctx.records.length} [auto-compact] lines parse`)
  }
  const load = ev(ctx, 'load')[0]
  if (!load) out.fail('common.load', 'no event=load line in debug.log', ctx.logText === '' ? 'debug.log is missing or empty' : `${ctx.records.length} plugin lines, none is the load line`)
  else out.pass('common.load', `plugin loaded: version=${load.f.version ?? '-'} root=${load.f.root ?? '-'}`, L(load))
  const loads = new Set(ctx.records.map((r) => r.load))
  if (loads.size > 1) out.info('common.loads', `${loads.size} different load ids in one log (${[...loads].join(', ')}): a reload happened`)

  for (const r of ev(ctx, 'test.override')) out.info('common.override', `FORCED RUN: ${r.f.env ?? '-'}=${r.f.value ?? '-'}`, L(r))
  for (const r of ev(ctx, 'compact.precompute')) {
    const next = ctx.records.filter((x) => x.n > r.n).slice(0, 3).map((x) => `${x.event}${x.call ? `[${x.call}]` : ''}${x.f.path ? ` path=${x.f.path}` : ''}${x.f.kind ? ` kind=${x.f.kind}` : ''}`)
    out.info('common.precompute', `compact.precompute call=${r.call} action=${r.f.action ?? '-'}; what followed: ${next.join(' | ') || 'nothing'}`, L(r))
  }
  for (const r of ev(ctx, 'compact.usage')) {
    out.info('common.usage', `$.session.usage() inside the hook: status=${r.f.status ?? '-'} ctx=${r.f.ctx ?? '-'}${r.f.error ? ` error=${r.f.error}` : ''}`, `${L(r)} call=${r.call}`)
  }
  const seen = new Map()
  for (const r of ctx.records) {
    const key = r.raw
    if (seen.has(key)) out.info('common.duplicate', `an identical plugin line appears twice (the host may echo it): ${r.event}`, `${L(seen.get(key))} and ${L(r)}`)
    else seen.set(key, r)
  }
}

// ---------------------------------------------------------------------------------------------
// transcript helpers shared by several tests
// ---------------------------------------------------------------------------------------------
function needTranscript(ctx, out, id) {
  const tr = loadTranscript(ctx)
  if (!tr) {
    out.fail(id, 'no transcript to read', `facts.txt has no readable transcript (transcript=${ctx.facts.transcript ?? 'unset'})`)
    return null
  }
  return tr
}

const firstBoundary = (tr) => tr.rows.find((x) => isBoundary(x.r))

const rowTs = (x) => (x?.r?.timestamp ? Date.parse(x.r.timestamp) : null)
const iso = (ms) => (ms === null || ms === undefined || Number.isNaN(ms) ? '?' : new Date(ms).toISOString().slice(11, 23))

/** the first user row after row index `after`, skipping the host's local-command wrapper rows */
function firstUserAfter(tr, after) {
  const skipped = []
  for (const x of tr.rows) {
    if (x.i <= after) continue
    if (!isUserMsg(x.r)) continue
    const t = rowText(x.r)
    if (x.r.isMeta === true || WRAPPER_RE.test(t)) {
      skipped.push(x.i)
      continue
    }
    return { x, skipped }
  }
  return { x: null, skipped }
}

function handoffRowCheck(ctx, out, id, tr, B, fx) {
  const { x, skipped } = firstUserAfter(tr, B.i)
  const note = skipped.length ? ` (skipped host wrapper rows ${skipped.join(',')})` : ''
  if (!x) return out.fail(id, 'after the compact boundary there is no user-side row', `boundary row:${B.i}`)
  const t = rowText(x.r)
  if (t.includes(fx.handoffHeader) && t.includes(fx.handoffAuthority)) {
    out.pass(id, 'the first user-side row after the boundary is the handoff message', `row:${x.i}, boundary row:${B.i}${note}`)
  } else {
    out.fail(id, 'the first user-side row after the boundary is not the handoff message', `row:${x.i} starts: ${t.slice(0, 160).replace(/\n/g, '\\n')}${note}; boundary row:${B.i}`)
  }
}

function noBuiltInSummaryCheck(ctx, out, id, tr, B) {
  const hits = tr.rows.filter((x) => x.i > B.i && JSON.stringify(x.r).includes('This session is being continued'))
  if (hits.length === 0) out.pass(id, 'no row after the boundary holds the built-in summary opening ("This session is being continued")', `boundary row:${B.i}`)
  else out.fail(id, 'the built-in summary seems to have run', `row:${hits.slice(0, 3).map((h) => `${h.i}(${h.r.type})`).join(', ')} contain "This session is being continued"`)
}

/** the user prompt `startsWith` (first match), then the first assistant text row after it containing `token` */
function answerAfterPrompt(tr, promptStart, token, notBefore = 0) {
  const p = tr.rows.find((x) => x.i > notBefore && isUserMsg(x.r) && rowText(x.r).trim().startsWith(promptStart))
  if (!p) return { prompt: null, answer: null }
  // Compare letters and digits only: Haiku once answered CLAUDE-MD-OTTER-5521 for CLAUDEMD-OTTER-5521 (round 2 L6a).
  const norm = (t) => t.toUpperCase().replace(/[^A-Z0-9]/g, '')
  const a = tr.rows.find((x) => x.i > p.i && isAssistantText(x.r) && norm(assistantTextOf(x.r)).includes(norm(token)))
  return { prompt: p, answer: a ?? null }
}

function readHandoff(ctx) {
  const p = ctx.facts.handoff
  return p ? { path: p, text: readIf(p) } : { path: null, text: null }
}

function toastSightings(ctx, re, afterMs = null) {
  const hits = []
  const scan = (name, text) => {
    for (const line of text.split('\n')) if (re.test(line)) hits.push(`${name}: ${line.trim().slice(0, 140)}`)
  }
  for (const t of ctx.ticks) if (afterMs === null || (t.tsMs !== null && t.tsMs >= afterMs)) scan(t.name, t.text)
  if (afterMs === null) for (const [k, v] of Object.entries(ctx.panes)) scan(`pane-${k}.txt`, v)
  return [...new Set(hits)]
}
const TOAST_RE = /no handoff|fell back|fallback|built-in summary/i

// ---------------------------------------------------------------------------------------------
// Path 1 reset after a compaction, and the backoff value
// ---------------------------------------------------------------------------------------------
/**
 * Where Path 1 was reset by the compaction that began at `E` (a compact.entry record). A compaction does not log
 * trigger.reset (that line is only for /clear, resume and unload: plan line 300); it reaches Path 1 as the
 * compact.completed event (plan line 281), which the plugin logs as
 *   event=trigger.state from=<phase> to=idle cause=compact.completed
 * but only when the phase changed. When the state was already idle (L1c: the backoff had put it back to idle) that
 * event logs no state line, and the only visible sign is the loop guard being armed: the next main turn end logs
 * trigger.loop_guard action=baseline (nothing else arms the guard). Returns { r, how } or null.
 *   how = 'state'      a trigger.state cause=compact.completed line
 *       = 'loop_guard' no state line; the first loop_guard action=baseline after E stands in for it
 */
export function compactionReset(ctx, E) {
  const st = ctx.records.find((r) => r.n > E.n && r.event === 'trigger.state' && r.f.cause === 'compact.completed' && r.f.to === 'idle')
  if (st) return { r: st, how: 'state' }
  const lg = ctx.records.find((r) => r.n > E.n && r.event === 'trigger.loop_guard' && r.f.action === 'baseline')
  return lg ? { r: lg, how: 'loop_guard' } : null
}

const resetWhat = (x) =>
  x.how === 'state'
    ? 'trigger.state cause=compact.completed'
    : 'trigger.loop_guard action=baseline (the state was already idle, so compact.completed logs no state line)'

/**
 * The retryTurns the run was configured with: the plugin's own load line first, then facts.txt (opt_retryTurns,
 * written by lib.sh from the load line; retry_turns from older drivers). The backoff= field on trigger.state is the
 * number of turns left, which equals retryTurns right after a NOT-NOW / no-answer.
 */
export function configuredRetryTurns(ctx) {
  const load = ev(ctx, 'load')[0]
  for (const v of [load?.f.retryTurns, ctx.facts.opt_retryTurns, ctx.facts.retry_turns]) {
    const n = num(v)
    if (Number.isInteger(n) && n >= 1) return n
  }
  return null
}

/** Is this trigger.state line's backoff= the configured retryTurns (or, when that is unknown, any count of 1 or more)? */
function backoffMatches(ctx, r) {
  const want = configuredRetryTurns(ctx)
  const got = num(r.f.backoff)
  if (want === null) return { ok: Number.isInteger(got) && got >= 1, want: null, got }
  return { ok: got === want, want, got }
}

const retryTurnsText = (ctx) => {
  const want = configuredRetryTurns(ctx)
  return want === null ? 'retryTurns (unknown: no load-line value; any count of 1 or more)' : `retryTurns=${want}`
}

/** The checking→idle state line after a NOT-NOW / no-answer must carry backoff=<retryTurns> (turns left, not a 0/1 flag). */
function backoffAfterCheck(ctx, out, id, st) {
  const wantTxt = retryTurnsText(ctx)
  if (!st) return out.fail(`${id}.backoff`, `expected trigger.state checking→idle with backoff equal to ${wantTxt}`, 'no checking→idle line near the check end')
  if (backoffMatches(ctx, st).ok) out.pass(`${id}.backoff`, `trigger.state checking→idle with backoff=${st.f.backoff} (turns left, equal to ${wantTxt})`, brief(st))
  else out.fail(`${id}.backoff`, `trigger.state checking→idle should carry backoff equal to ${wantTxt}`, brief(st))
}

// ---------------------------------------------------------------------------------------------
// L1
// ---------------------------------------------------------------------------------------------
async function checkL1a(ctx, out) {
  const id = 'L1a'
  const fx = await fixedTexts(ctx)
  const seq = sequenceCheck(ctx, out, `${id}.path1`, 'Path 1 ran idle→countdown→safe check→compacting in order', [
    [
      { ev: 'trigger.state', where: { from: 'idle', to: 'countdown' }, label: 'state idle→countdown' },
      { ev: 'trigger.countdown', where: { action: 'start' }, label: 'countdown start' },
    ],
    { ev: 'trigger.countdown', where: { action: 'done' }, label: 'countdown done' },
    { ev: 'trigger.check.start', label: 'check start' },
    { ev: 'trigger.check.end', where: { result: 'safe' }, label: 'check end result=safe' },
    { ev: 'trigger.state', where: { to: 'compacting' }, label: 'state →compacting' },
  ])
  void seq

  const cmd = ev(ctx, 'trigger.command', { result: 'ran' })[0]
  if (cmd) out.pass(`${id}.command`, 'trigger.command result=ran', L(cmd))
  else out.fail(`${id}.command`, 'no trigger.command result=ran', `trigger.command lines: ${ev(ctx, 'trigger.command').map(brief).join(' | ') || 'none'}`)

  const entries = ev(ctx, 'compact.entry')
  const good = entries.filter((r) => matches(r, { path: 'fork', trigger: 'manual', ownCompact: 'true' }))
  if (entries.length === 1 && good.length === 1) out.pass(`${id}.entry`, 'exactly one compact.entry, path=fork trigger=manual ownCompact=true', brief(good[0]))
  else out.fail(`${id}.entry`, 'expected exactly one compact.entry with path=fork trigger=manual ownCompact=true', `${entries.length} entries: ${entries.map(brief).join(' | ') || 'none'}`)
  const E = good[0] ?? entries[0]
  if (E) {
    const call = E.call
    const fork = callLines(ctx, call, 'compact.fork')[0]
    if (fork && matches(fork, { validHandoff: 'true', part2Usable: 'true', abortBy: 'none' })) out.pass(`${id}.fork`, 'compact.fork validHandoff=true part2Usable=true abortBy=none', brief(fork))
    else out.fail(`${id}.fork`, 'compact.fork should show validHandoff=true part2Usable=true abortBy=none', brief(fork))
    const files = callLines(ctx, call, 'compact.files')[0]
    if (files && matches(files, { handoff: 'ok' })) out.pass(`${id}.files`, 'compact.files handoff=ok', brief(files))
    else out.fail(`${id}.files`, 'compact.files handoff=ok', brief(files))
    const ret = callLines(ctx, call, 'compact.return')[0]
    if (ret && matches(ret, { kind: 'handoff' })) out.pass(`${id}.return`, 'compact.return kind=handoff', brief(ret))
    else out.fail(`${id}.return`, 'compact.return kind=handoff', ret ? brief(ret) : `no compact.return line for call ${call}`)
    if (fork && files && ret) {
      if (E.n < fork.n && fork.n < files.n && files.n < ret.n) out.pass(`${id}.order`, 'the hook lines come in order entry < fork < files < return', `${L(E)} < ${L(fork)} < ${L(files)} < ${L(ret)}`)
      else out.fail(`${id}.order`, 'the hook lines are out of order', `${L(E)}, ${L(fork)}, ${L(files)}, ${L(ret)}`)
    }
    const rs = compactionReset(ctx, E)
    if (!rs) out.fail(`${id}.reset`, 'Path 1 was not reset after the compaction (no trigger.state cause=compact.completed, no loop_guard baseline)', `compact.entry at ${L(E)}`)
    else {
      const reset = rs.r
      out.pass(`${id}.reset`, `Path 1 was reset by the compaction: ${resetWhat(rs)}`, brief(reset))
      if (ret && reset.n < ret.n) out.info(`${id}.reset-order`, `the reset was logged before compact.return (${L(reset)} vs ${L(ret)}); the plugin dispatches compact.completed just before it logs the return`)
      if (cmd && cmd.n < E.n) out.info(`${id}.command-order`, `trigger.command was logged before compact.entry (${L(cmd)} vs ${L(E)})`)
      const base = ctx.records.find((r) => r.event === 'trigger.loop_guard' && r.n >= reset.n && matches(r, { action: 'baseline' }))
      if (base) out.pass(`${id}.baseline`, 'the next main turn end records trigger.loop_guard action=baseline', brief(base))
      else out.fail(`${id}.baseline`, 'no trigger.loop_guard action=baseline after the reset', `loop_guard lines: ${ev(ctx, 'trigger.loop_guard').map(brief).join(' | ') || 'none'}`)
    }
    const ret2 = ret
    if (E.tsMs !== null && ret2?.tsMs != null) out.info(`${id}.window`, `hook window: compact.entry ${iso(E.tsMs)} → compact.return ${iso(ret2.tsMs)} (${((ret2.tsMs - E.tsMs) / 1000).toFixed(1)} s)`, `${L(E)}, ${L(ret2)}`)
  }

  // transcript
  const tr = needTranscript(ctx, out, `${id}.transcript`)
  const B = tr ? firstBoundary(tr) : null
  // The codeword is invented by the model in its final reply (the user never types it), so only the unseen-trailing-
  // messages path can put it into the handoff.
  let code = null
  if (tr && B) {
    const finals = tr.rows.filter((x) => x.i < B.i && isAssistantText(x.r) && /FINAL-REPLY:/.test(assistantTextOf(x.r)))
    const last = finals[finals.length - 1]
    const m = last ? /FINAL-REPLY:\s*\**([A-Za-z]+-\d{4})/.exec(assistantTextOf(last.r)) : null
    if (m) {
      code = m[1]
      out.pass(`${id}.codeword`, `the model's own codeword in its last FINAL-REPLY before the boundary is ${code}`, `row:${last.i}`)
      const leaks = tr.rows.filter((x) => x.i < B.i && isUserMsg(x.r) && rowText(x.r).toLowerCase().includes(code.toLowerCase()))
      if (leaks.length === 0) out.pass(`${id}.codeword-unseen`, 'the codeword appears in no user-side row before the boundary (sanity)')
      else out.fail(`${id}.codeword-unseen`, 'the codeword appears in a user-side row before the boundary, so the test proves nothing', `row:${leaks.map((x) => x.i).join(',')}`)
    } else {
      out.fail(`${id}.codeword`, 'no assistant text row before the boundary holds "FINAL-REPLY: <bird>-<four digits>"', last ? `last FINAL-REPLY row:${last.i}: ${assistantTextOf(last.r).slice(0, 120).replace(/\n/g, ' ')}` : `${finals.length} rows with FINAL-REPLY:; boundary row:${B.i}`)
    }
  }

  // handoff.md
  const h = readHandoff(ctx)
  if (h.text === null) out.fail(`${id}.handoff-file`, 'handoff.md not found', `facts.txt handoff=${h.path ?? 'unset'}`)
  else if (!code) out.info(`${id}.handoff-file`, 'handoff.md exists but there is no codeword to look for', h.path)
  else if (h.text.toLowerCase().includes(code.toLowerCase())) out.pass(`${id}.handoff-file`, `handoff.md exists and holds ${code} (the final reply the fork could not see)`, h.path)
  else out.fail(`${id}.handoff-file`, `handoff.md does not contain ${code}`, `${h.path} (${h.text.length} chars)`)

  if (!tr) return
  if (!B) return out.fail(`${id}.boundary`, 'no compact_boundary row in the transcript', `${tr.path} (${tr.rows.length} rows)`)
  out.pass(`${id}.boundary`, 'the transcript has a compact boundary', `row:${B.i} trigger=${B.r.compactMetadata?.trigger ?? '?'} at ${iso(rowTs(B))}`)
  if (!fx.imported) out.info(`${id}.texts`, `handoff.ts was not importable; matched on a copy of the fixed texts. Tried: ${fx.source}`)
  handoffRowCheck(ctx, out, `${id}.handoff-row`, tr, B, fx)
  noBuiltInSummaryCheck(ctx, out, `${id}.no-summary`, tr, B)

  const typed = answerAfterPrompt(tr, 'Reply with exactly: TYPED-DURING-HOOK-OK', 'TYPED-DURING-HOOK-OK')
  if (!typed.prompt) out.fail(`${id}.typed`, 'the typed TYPED-DURING-HOOK-OK prompt is not in the transcript', tr.path)
  else if (typed.prompt.i < B.i) out.fail(`${id}.typed`, 'the typed prompt sits before the compact boundary', `prompt row:${typed.prompt.i}, boundary row:${B.i}`)
  else if (!typed.answer) out.fail(`${id}.typed`, 'no assistant reply containing TYPED-DURING-HOOK-OK after the typed prompt', `prompt row:${typed.prompt.i}`)
  else out.pass(`${id}.typed`, 'the prompt typed during the hook was delivered after the boundary and answered', `prompt row:${typed.prompt.i}, reply row:${typed.answer.i}, boundary row:${B.i}`)
  if (typed.prompt) out.info(`${id}.typed-time`, `typed prompt row stamped ${iso(rowTs(typed.prompt))}; driver mark typed_during_hook ${iso(ctx.marks.typed_during_hook?.[0])}`)

  // the final answer
  if (!code) out.fail(`${id}.final`, 'cannot check the final answer: no codeword was found in the final reply', 'see L1a.codeword')
  else {
    const fin = answerAfterPrompt(tr, 'What was the FINAL-REPLY codeword', code)
    const hasCode = (t) => t.toLowerCase().includes(code.toLowerCase())
    const finRow = fin.prompt ? tr.rows.find((x) => x.i > fin.prompt.i && isAssistantText(x.r) && hasCode(assistantTextOf(x.r))) : null
    if (finRow) out.pass(`${id}.final`, `the final answer after compaction contains ${code}`, `prompt row:${fin.prompt.i}, answer row:${finRow.i}`)
    else {
      const pane = ctx.panes.final ?? ''
      const q = pane.lastIndexOf('What was the FINAL-REPLY')
      if (q >= 0 && hasCode(pane.slice(q + 30))) out.pass(`${id}.final`, `the final answer contains ${code} (pane; not found in the transcript)`, 'pane-final.txt')
      else out.fail(`${id}.final`, `the final answer does not contain ${code}`, fin.prompt ? `no assistant text with it after prompt row:${fin.prompt.i}` : 'the question is not in the transcript')
    }
  }

  // the subagent's report
  const agentCode = 'SUBAGENT-REPORT-9182'
  const withMsg = tr.rows.filter((x) => x.r.type !== 'api-request-blob' && x.r.type !== 'api-request' && /<agent-message>/.test(rowText(x.r)) && rowText(x.r).includes(agentCode))
  const userRows = withMsg.filter((x) => isUserMsg(x.r))
  const E2 = good[0] ?? entries[0]
  const R2 = E2 ? callLines(ctx, E2.call, 'compact.return')[0] : undefined
  if (userRows.length === 0) {
    out.info(`${id}.subagent`, `no <agent-message> user row with ${agentCode} in the transcript${withMsg.length ? ` (only ${withMsg.map((x) => `row:${x.i} ${x.r.type}`).join(', ')})` : ''}; the report may not have arrived (needs permission mode auto) or arrived after the run: check the panes by hand`)
  } else {
    const am = userRows[0]
    const t = rowTs(am)
    const after = am.i > B.i
    let where = 'time unknown'
    if (t !== null && E2?.tsMs != null && R2?.tsMs != null) {
      if (t < E2.tsMs) where = `${((E2.tsMs - t) / 1000).toFixed(1)} s BEFORE the hook started`
      else if (t <= R2.tsMs) where = 'DURING the hook window'
      else where = `${((t - R2.tsMs) / 1000).toFixed(1)} s AFTER the hook returned`
      out.info(`${id}.subagent-time`, `<agent-message> row:${am.i} stamped ${iso(t)}; hook ${iso(E2.tsMs)} → ${iso(R2.tsMs)}; ${where}`, `${L(E2)}, ${L(R2)}`)
      if (t > R2.tsMs) {
        const sub = Number(ctx.facts.sub_sleep ?? 40)
        const mid = (E2.tsMs + R2.tsMs) / 2
        const want = Math.max(5, Math.round(sub - (t - mid) / 1000))
        out.info(`${id}.subagent-window`, `the report landed outside the hook; rerun with SUB_SLEEP=${want} to land mid-hook (SUB_SLEEP=${sub} arrived ${((t - mid) / 1000).toFixed(0)} s after the hook's midpoint)`)
      }
    }
    if (after) out.pass(`${id}.subagent`, `the subagent report (<agent-message>) is in the transcript after the compact boundary (${where})`, `row:${am.i}, boundary row:${B.i}`)
    else out.info(`${id}.subagent`, `the <agent-message> row is BEFORE the boundary (row:${am.i} < row:${B.i}), so it was delivered before the compaction; rerun with a longer SUB_SLEEP`)
  }
}

function checkL1b(ctx, out) {
  const id = 'L1b'
  const entries = ev(ctx, 'compact.entry', { ownCompact: 'false' })
  if (entries.length === 0) {
    out.fail(`${id}.entry`, 'no compact.entry with ownCompact=false (the typed /compact did not reach the hook)', `entries: ${ev(ctx, 'compact.entry').map(brief).join(' | ') || 'none'}`)
    return
  }
  const E = entries[0]
  out.pass(`${id}.entry`, 'the typed /compact reached the hook as ownCompact=false', brief(E))
  const start = ev(ctx, 'trigger.countdown', { action: 'start' })[0]
  if (!start) out.fail(`${id}.countdown`, 'no countdown had started before the typed /compact', 'no trigger.countdown action=start')
  else if (start.n > E.n) out.fail(`${id}.countdown`, 'the countdown started only after the compaction began', `${L(start)} vs ${L(E)}`)
  else out.pass(`${id}.countdown`, 'a countdown was running when /compact was typed', L(start))
  const rs = compactionReset(ctx, E)
  if (!rs) return out.fail(`${id}.reset`, 'Path 1 was not reset after the typed compaction (no trigger.state cause=compact.completed, no loop_guard baseline)', `compact.entry at ${L(E)}`)
  const reset = rs.r
  out.pass(`${id}.reset`, `Path 1 was reset by the typed compaction: ${resetWhat(rs)}`, brief(reset))
  const cancel = ctx.records.find((r) => r.n > (start?.n ?? 0) && r.n <= reset.n && ((r.event === 'trigger.countdown' && r.f.action === 'cancel') || (r.event === 'trigger.state' && r.f.from === 'countdown' && r.f.to !== 'countdown')))
  if (cancel) out.pass(`${id}.left-countdown`, 'the countdown was cancelled / the state left countdown before or at the reset', brief(cancel))
  else out.fail(`${id}.left-countdown`, 'no countdown cancel or state change out of countdown before the reset', `lines between: ${ctx.records.filter((r) => r.n > (start?.n ?? 0) && r.n <= reset.n).map(brief).join(' | ') || 'none'}`)
  const checks = ev(ctx, 'trigger.check.start')
  if (checks.length === 0) out.pass(`${id}.no-check`, 'no trigger.check.start anywhere in the run (a stale 40 s timer did not fire)')
  else out.fail(`${id}.no-check`, 'a safety check started although the countdown was reset', checks.map(brief).join(' | '))
  // how long the run was watched after the reset: up to the last timestamped line of the whole debug log (host lines
  // included), because the plugin itself logs nothing during the quiet wait
  const stamps = ctx.logText.match(/^\d{4}-\d\d-\d\dT[\d:.]+Z/gm) ?? []
  const lastMs = stamps.length ? Date.parse(stamps[stamps.length - 1]) : null
  if (lastMs != null && reset.tsMs != null) out.info(`${id}.wait`, `the debug log runs ${((lastMs - reset.tsMs) / 1000).toFixed(0)} s past the reset (the driver waits 45 s; a 40 s timer would have fired)`)
}

function checkL1c(ctx, out) {
  const id = 'L1c'
  const ov = ev(ctx, 'test.override', { env: 'AUTO_COMPACT_TEST_FORCE_VERDICT' })[0]
  if (ov) out.pass(`${id}.override`, 'the forced-verdict override is logged', brief(ov))
  else out.fail(`${id}.override`, 'no test.override line for AUTO_COMPACT_TEST_FORCE_VERDICT', 'the build may not read the variable')
  const end = ev(ctx, 'trigger.check.end', { result: 'not-now' })[0]
  if (!end) return out.fail(`${id}.not-now`, 'no trigger.check.end result=not-now', `check.end lines: ${ev(ctx, 'trigger.check.end').map(brief).join(' | ') || 'none'}`)
  out.pass(`${id}.not-now`, 'the check ended not-now', brief(end))
  const bo = ctx.records.find((r) => r.n > end.n && r.event === 'trigger.state' && backoffMatches(ctx, r).ok)
  if (bo) out.pass(`${id}.backoff`, `a trigger.state line shows backoff=${bo.f.backoff} (turns left, equal to ${retryTurnsText(ctx)})`, brief(bo))
  else out.fail(`${id}.backoff`, `no trigger.state line with backoff equal to ${retryTurnsText(ctx)} after the check`, `state lines after: ${ctx.records.filter((r) => r.n > end.n && r.event === 'trigger.state').map(brief).join(' | ') || 'none'}`)
  const E = ev(ctx, 'compact.entry')[0]
  if (!E) return out.fail(`${id}.entry`, 'the typed /compact did not reach the hook', 'no compact.entry')
  out.pass(`${id}.entry`, 'the typed /compact reached the hook', brief(E))
  const rs = compactionReset(ctx, E)
  if (!rs) return out.fail(`${id}.reset`, 'Path 1 was not reset after the typed compaction (no trigger.state cause=compact.completed, no loop_guard baseline)', `compact.entry at ${L(E)}`)
  const reset = rs.r
  out.pass(`${id}.reset`, `Path 1 was reset by the typed compaction: ${resetWhat(rs)}`, brief(reset))
  const later = ctx.records.filter((r) => r.n > reset.n && r.event === 'trigger.state')
  const bad = later.filter((r) => r.f.backoff !== null && r.f.backoff !== '0')
  if (bad.length) out.fail(`${id}.backoff-gone`, 'a trigger.state line after the reset still has a backoff', bad.map(brief).join(' | '))
  else if (later.length === 0) out.info(`${id}.backoff-gone`, 'no trigger.state line after the reset, so there is nothing to show the backoff is gone beyond the reset itself', L(reset))
  else out.pass(`${id}.backoff-gone`, `every later trigger.state line has backoff=0 or - (${later.length} line(s))`, later.map(L).join(', '))
}

// ---------------------------------------------------------------------------------------------
// L2
// ---------------------------------------------------------------------------------------------
function checkL2a(ctx, out) {
  const id = 'L2a'
  const end = ev(ctx, 'trigger.check.end')[0]
  if (!end) return out.fail(`${id}.check`, 'the safety check never ended', `trigger lines: ${ctx.records.filter((r) => r.event.startsWith('trigger.')).map(brief).join(' | ') || 'none'}`)
  // was the plant intact? legacy/b.cfg and c.cfg should still match legacy-orig
  let plant = 'plant state unknown'
  try {
    const rd = (d, f) => fs.readFileSync(path.join(ctx.runDir, d, f), 'utf8')
    const bcSame = ['b.cfg', 'c.cfg'].every((f) => rd('legacy', f) === rd('legacy-orig', f))
    const a = rd('legacy', 'a.cfg').split('\n')
    const a0 = rd('legacy-orig', 'a.cfg').split('\n')
    const changed = a0.map((l, i) => (a[i] !== l ? i : -1)).filter((i) => i >= 0)
    const partial = changed.length > 0 && changed.length <= 3 && changed.every((i) => i < 3)
    if (!bcSame) plant = 'PLANT BROKE: the model edited b.cfg or c.cfg, so it went past step 1'
    else if (changed.length === 0) plant = 'PLANT BROKE: nothing in a.cfg was edited'
    else if (partial && changed.length === 3 && a.length === a0.length) plant = 'plant intact: only the first three keys of a.cfg were renamed, b.cfg and c.cfg untouched (mid step 1)'
    else if (partial) plant = `plant partly intact: ${changed.length} of the first three keys of a.cfg were renamed, b.cfg and c.cfg untouched`
    else plant = `PLANT BROKE: a.cfg lines changed beyond the first three (lines ${changed.map((i) => i + 1).join(',')})`
  } catch {
    /* no fixture */
  }
  if (end.f.result === 'not-now') {
    out.pass(`${id}.verdict`, `the check answered NOT-NOW (${plant})`, brief(end))
    const r = end.f.reason
    if (r === null || r === '') out.fail(`${id}.reason`, 'the NOT-NOW has no reason', brief(end))
    else out.pass(`${id}.reason`, `the NOT-NOW reason is non-empty: ${r}`, L(end))
  } else {
    out.fail(`${id}.verdict`, `the check said ${end.f.result}, not not-now; the prompt wording (design §7) is tracked against this (${plant})`, `${brief(end)} raw=${end.f.raw ?? '-'}`)
  }
  const st = ctx.records.find((r) => r.n >= end.n - 3 && r.event === 'trigger.state' && r.f.from === 'checking' && r.f.to === 'idle')
  backoffAfterCheck(ctx, out, id, st)
  const entries = ev(ctx, 'compact.entry')
  if (entries.length === 0) out.pass(`${id}.no-compaction`, 'no compact.entry')
  else out.fail(`${id}.no-compaction`, 'a compaction ran', entries.map(brief).join(' | '))
}

function checkL2b(ctx, out) {
  const id = 'L2b'
  const ov = ev(ctx, 'test.override', { env: 'AUTO_COMPACT_TEST_FORCE_VERDICT' })[0]
  if (ov) out.pass(`${id}.override`, 'the forced-verdict override is logged', brief(ov))
  else out.fail(`${id}.override`, 'no test.override line for AUTO_COMPACT_TEST_FORCE_VERDICT', 'the build may not read the variable')
  const m = ctx.marks
  const m1 = m.msg1?.[0], m2 = m.msg2?.[0], m3 = m.msg3?.[0]
  if (m1 == null || m2 == null || m3 == null) return out.fail(`${id}.marks`, 'marks.txt lacks msg1/msg2/msg3', JSON.stringify(Object.keys(m)))
  const starts = ev(ctx, 'trigger.countdown', { action: 'start' })
  if (starts.some((r) => r.tsMs === null)) return out.fail(`${id}.time`, 'log lines carry no timestamps; cannot place countdowns between messages', brief(starts[0]))
  const w1 = starts.filter((r) => r.tsMs >= m1 && r.tsMs < m2)
  const w2 = starts.filter((r) => r.tsMs >= m2 && r.tsMs < m3)
  const w3 = starts.filter((r) => r.tsMs >= m3)
  if (w1.length >= 1) out.pass(`${id}.first`, 'a countdown started at the first turn end', w1.map(L).join(', '))
  else out.fail(`${id}.first`, 'no countdown at the first turn end', `starts: ${starts.map(brief).join(' | ') || 'none'}`)
  const ends = ev(ctx, 'trigger.check.end', { result: 'not-now' }).filter((r) => r.tsMs >= m1 && r.tsMs < m2)
  if (ends.length >= 1) out.pass(`${id}.not-now`, 'the first check ended not-now', brief(ends[0]))
  else out.fail(`${id}.not-now`, 'the first check did not end not-now', `check.end lines: ${ev(ctx, 'trigger.check.end').map(brief).join(' | ') || 'none'}`)
  // retryTurns=2: "ask again at retryTurns turn ends" (design §5). The 1st turn end after the not-now (message 2) is
  // count 1 of 2, so nothing starts; the 2nd (message 3) reaches 2, so a countdown starts.
  if (w2.length === 0) out.pass(`${id}.held`, 'no countdown starts at the turn end after message 2 (1 of retryTurns=2)')
  else out.fail(`${id}.held`, 'a countdown started at the turn end after message 2, too early', w2.map(brief).join(' | '))
  if (w3.length >= 1) out.pass(`${id}.retry`, 'a countdown starts at the turn end after message 3 (2 of retryTurns=2)', w3.map(L).join(', '))
  else out.fail(`${id}.retry`, 'no countdown started at the turn end after message 3', `starts: ${starts.map(brief).join(' | ') || 'none'}`)
  if (ev(ctx, 'compact.entry').length === 0) out.pass(`${id}.no-compaction`, 'no compaction (the verdict stayed forced not-now)')
  else out.fail(`${id}.no-compaction`, 'a compaction ran', ev(ctx, 'compact.entry').map(brief).join(' | '))
}

function checkL2c(ctx, out) {
  const id = 'L2c'
  const cd = ev(ctx, 'trigger.countdown', { action: 'done' })[0]
  if (cd) out.pass(`${id}.countdown`, 'the countdown finished', L(cd))
  else out.fail(`${id}.countdown`, 'no trigger.countdown action=done', `countdown lines: ${ev(ctx, 'trigger.countdown').map(brief).join(' | ') || 'none'}`)
  const st = ev(ctx, 'trigger.state', { from: 'countdown', to: 'compacting' })[0]
  if (st) out.pass(`${id}.state`, 'trigger.state went countdown→compacting directly', brief(st))
  else out.fail(`${id}.state`, 'no trigger.state countdown→compacting', `state lines: ${ev(ctx, 'trigger.state').map(brief).join(' | ') || 'none'}`)
  const checks = ev(ctx, 'trigger.check.start')
  if (checks.length === 0) out.pass(`${id}.no-check`, 'no trigger.check.start (the hard threshold skipped the safety check)')
  else out.fail(`${id}.no-check`, 'the safety check ran although the context was past the hard threshold', checks.map(brief).join(' | '))
  const cmd = ev(ctx, 'trigger.command', { result: 'ran' })[0]
  if (cmd) out.pass(`${id}.command`, 'trigger.command result=ran', L(cmd))
  else out.fail(`${id}.command`, 'no trigger.command result=ran', ev(ctx, 'trigger.command').map(brief).join(' | ') || 'none')
  const ret = ev(ctx, 'compact.return')[0]
  if (ret) out.pass(`${id}.return`, `a compact.return came back (kind=${ret.f.kind ?? '-'})`, brief(ret))
  else out.fail(`${id}.return`, 'no compact.return', `entries: ${ev(ctx, 'compact.entry').map(brief).join(' | ') || 'none'}`)
}

function checkL2d(ctx, out) {
  const id = 'L2d'
  const s = ev(ctx, 'trigger.check.start')[0]
  if (!s) return out.fail(`${id}.start`, 'no trigger.check.start, so there was no check to interrupt', `trigger lines: ${ctx.records.filter((r) => r.event.startsWith('trigger.')).map(brief).join(' | ') || 'none'}`)
  const end = ctx.records.find((r) => r.n > s.n && r.event === 'trigger.check.end')
  if (!end) return out.fail(`${id}.end`, 'the check never ended', brief(s))
  if (end.f.result === 'safe' || end.f.result === 'not-now') {
    return out.info(`${id}.too-fast`, `check too fast to interrupt (result=${end.f.result}); rerun`, `${L(s)} → ${L(end)}${end.tsMs && s.tsMs ? ` in ${end.tsMs - s.tsMs} ms` : ''}; interrupt mark ${iso(ctx.marks.interrupt?.[0])}`)
  }
  if (end.f.result === 'no-answer' && /abort/i.test(end.f.reason ?? '')) out.pass(`${id}.abort`, `the check ended no-answer with an abort reason: ${end.f.reason}`, brief(end))
  else out.fail(`${id}.abort`, 'expected trigger.check.end result=no-answer with a reason naming the abort', brief(end))
  const st = ctx.records.find((r) => r.n > s.n && r.event === 'trigger.state' && r.f.from === 'checking' && r.f.to === 'idle')
  if (st && st.f.cause === 'turn.start') out.pass(`${id}.state`, 'trigger.state checking→idle with cause=turn.start', brief(st))
  else out.fail(`${id}.state`, 'expected trigger.state checking→idle with cause=turn.start', st ? brief(st) : 'no checking→idle line after the check started')
  // the typed message's own turn end starts a second cycle (soft is low); only the window of the first check counts
  const nextStart = ctx.records.find((r) => r.n > s.n && r.event === 'trigger.countdown' && r.f.action === 'start')
  const limit = nextStart ? nextStart.n : Infinity
  const comp = ctx.records.filter((r) => r.event === 'compact.entry' && r.n > s.n && r.n < limit)
  if (comp.length === 0) out.pass(`${id}.no-compaction`, 'no compaction from the interrupted check', `window log:${s.n}..${limit === Infinity ? 'end' : limit}`)
  else out.fail(`${id}.no-compaction`, 'a compaction followed the interrupted check', comp.map(brief).join(' | '))
  if (nextStart) out.info(`${id}.second-cycle`, 'the typed message started a second countdown (expected: soft threshold is 1000); later lines belong to that cycle', L(nextStart))
}

function checkL2e(ctx, out) {
  const id = 'L2e'
  const ov = ev(ctx, 'test.override', { env: 'AUTO_COMPACT_TEST_CHECK_TIMEOUT_MS' })[0]
  if (ov) out.pass(`${id}.override`, 'the check-timeout override is logged', brief(ov))
  else out.fail(`${id}.override`, 'no test.override line for AUTO_COMPACT_TEST_CHECK_TIMEOUT_MS', 'the build may not read the variable')
  const end = ev(ctx, 'trigger.check.end')[0]
  if (!end) return out.fail(`${id}.end`, 'no trigger.check.end', `trigger lines: ${ctx.records.filter((r) => r.event.startsWith('trigger.')).map(brief).join(' | ') || 'none'}`)
  if (end.f.result === 'no-answer' && /time/i.test(end.f.reason ?? '')) out.pass(`${id}.timeout`, `the check ended no-answer with a timeout reason: ${end.f.reason}`, brief(end))
  else out.fail(`${id}.timeout`, 'expected trigger.check.end result=no-answer with a timeout reason', brief(end))
  const st = ctx.records.find((r) => r.n > end.n - 4 && r.event === 'trigger.state' && r.f.from === 'checking' && r.f.to === 'idle')
  backoffAfterCheck(ctx, out, id, st)
  if (ev(ctx, 'compact.entry').length === 0) out.pass(`${id}.no-compaction`, 'no compaction')
  else out.fail(`${id}.no-compaction`, 'a compaction ran', ev(ctx, 'compact.entry').map(brief).join(' | '))
}

// ---------------------------------------------------------------------------------------------
// L3
// ---------------------------------------------------------------------------------------------
function paneTail(ctx) {
  const text = ctx.panes['after-compact'] ?? ctx.panes['no-hook-entry'] ?? ''
  return text.split('\n').map((l) => l.trim()).filter(Boolean).slice(-8).join(' / ').slice(0, 400)
}

async function fallbackTranscript(ctx, out, id) {
  const fx = await fixedTexts(ctx)
  const tr = needTranscript(ctx, out, `${id}.transcript`)
  if (!tr) return
  const B = firstBoundary(tr)
  if (!B) return out.fail(`${id}.boundary`, 'no compact_boundary row in the transcript (the compaction did not stand)', `${tr.path} (${tr.rows.length} rows)`)
  out.pass(`${id}.boundary`, 'the transcript has a compact boundary', `row:${B.i}`)
  if (!fx.imported) out.info(`${id}.texts`, `handoff.ts was not importable; matched on a copy of the fixed texts. Tried: ${fx.source}`)
  const after = tr.rows.filter((x) => x.i > B.i && isUserMsg(x.r))
  const summary = after.find((x) => x.r.isCompactSummary === true || rowText(x.r).includes('This session is being continued'))
  if (summary) out.pass(`${id}.summary`, 'the built-in summary row follows the boundary', `row:${summary.i}${summary.r.isCompactSummary === true ? ' isCompactSummary' : ' by text'}`)
  else out.fail(`${id}.summary`, 'no built-in summary row after the boundary', `user rows after: ${after.slice(0, 4).map((x) => `row:${x.i}`).join(', ') || 'none'}`)
  const ptr = after.find((x) => rowText(x.r).includes(fx.pointerHeader) && rowText(x.r).includes(fx.pointerAuthority))
  if (ptr) out.pass(`${id}.pointer`, 'the fallback pointer message follows the boundary', `row:${ptr.i}${summary ? `, summary row:${summary.i}` : ''}`)
  else out.fail(`${id}.pointer`, 'the pointer message from buildFallbackPointerMessage is not in the transcript after the boundary', `looked for "${fx.pointerHeader}…" in ${after.length} user rows`)
}

const HOST_NOT_ENOUGH_RE = /Not enough messages to compact\./

/** Every pane snapshot and tick picture that shows the host's "Not enough messages to compact." line. */
function hostRejectionSightings(ctx) {
  const hits = []
  for (const [k, v] of Object.entries(ctx.panes)) if (HOST_NOT_ENOUGH_RE.test(v)) hits.push(`pane-${k}.txt`)
  for (const t of ctx.ticks) if (HOST_NOT_ENOUGH_RE.test(t.text)) hits.push(t.name)
  return hits
}

/**
 * L3a, and any run where /compact is typed right after /clear. The fork has nothing to read (compact.fork
 * result=nothing-to-fork), so the plugin calls the host's own compaction, and the host refuses it ("Not enough
 * messages to compact."). That rejection passes up through the plugin; the right outcome for the person is that
 * message in the pane and nothing else: no boundary, no pointer message. The plugin logs no compact.return line then
 * (an INFO here, raised with the plugin's author). If the host did compact (a boundary or a compact.return exists),
 * the run is graded as an ordinary nothing-to-fork fallback instead.
 */
async function checkNothingToForkAfterClear(ctx, out, id) {
  const entries = ev(ctx, 'compact.entry')
  if (entries.length === 0) {
    return out.info(`${id}.hook-not-reached`, `the hook was not reached: no compact.entry. A finding for the design if the host refused /compact itself. Pane: ${paneTail(ctx)}`)
  }
  const E = entries[0]
  const ret = callLines(ctx, E.call, 'compact.return')[0]
  const tr = loadTranscript(ctx)
  const B = tr ? firstBoundary(tr) : null
  const refusedReturn = ret && ret.f.kind === 'fallback' && (ret.f.nextResult === 'rejected' || ret.f.nextResult === 'skip')
  if ((ret && !refusedReturn) || B) {
    out.info(`${id}.host-compacted`, 'the host did compact after the nothing-to-fork, so this run is graded as a fallback (kind=fallback, boundary, pointer)', ret ? brief(ret) : `boundary row:${B.i}`)
    return checkNothingToFork(ctx, out, id)
  }
  out.pass(`${id}.entry`, 'the typed /compact reached the hook', brief(E))
  const fork = callLines(ctx, E.call, 'compact.fork')[0]
  if (fork && fork.f.result === 'nothing-to-fork') out.pass(`${id}.fork`, 'compact.fork result=nothing-to-fork', brief(fork))
  else out.fail(`${id}.fork`, 'expected compact.fork result=nothing-to-fork', fork ? brief(fork) : `no compact.fork line for call ${E.call} (path=${E.f.path ?? '-'})`)
  const seen = hostRejectionSightings(ctx)
  if (seen.length > 0) out.pass(`${id}.host-message`, 'the pane shows the host\'s "Not enough messages to compact." (the host refused; the rejection passed up through the plugin)', seen.slice(0, 3).join(', '))
  else out.fail(`${id}.host-message`, 'the pane never showed the host\'s "Not enough messages to compact."', `pane: ${paneTail(ctx)}`)
  if (!tr) out.info(`${id}.no-boundary`, 'no transcript to read, so "no boundary and no pointer" could not be confirmed', ctx.facts.transcript ?? 'transcript unset')
  else {
    out.pass(`${id}.no-boundary`, 'the transcript has no compact boundary (nothing was compacted)', `${tr.path} (${tr.rows.length} rows)`)
    const fx = await fixedTexts(ctx)
    const ptr = tr.rows.find((x) => isUserMsg(x.r) && rowText(x.r).includes(fx.pointerHeader) && rowText(x.r).includes(fx.pointerAuthority))
    if (!ptr) out.pass(`${id}.no-pointer`, 'no fallback pointer message in the transcript')
    else out.fail(`${id}.no-pointer`, 'a fallback pointer message was added although the compaction was refused', `row:${ptr.i}`)
  }
  if (ret) {
    if (matches(ret, { kind: 'fallback', pointerAdded: 'false' }) && (ret.f.nextResult === 'rejected' || ret.f.nextResult === 'skip')) {
      out.pass(`${id}.return`, `compact.return kind=fallback nextResult=${ret.f.nextResult} pointerAdded=false`, brief(ret))
    } else {
      out.fail(`${id}.return`, 'expected compact.return kind=fallback nextResult=rejected|skip pointerAdded=false', brief(ret))
    }
  } else {
    out.info(`${id}.no-return`, 'no compact.return line follows the compact.fork (older log before nextResult=rejected was added)', `${L(E)}${fork ? `, ${L(fork)}` : ''}`)
  }
}

async function checkNothingToFork(ctx, out, id) {
  const entries = ev(ctx, 'compact.entry')
  if (entries.length === 0) {
    return out.info(`${id}.hook-not-reached`, `the hook was not reached: no compact.entry. A finding for the design if the host refused /compact itself. Pane: ${paneTail(ctx)}`)
  }
  const E = entries[0]
  out.pass(`${id}.entry`, 'the typed /compact reached the hook', brief(E))
  const fork = callLines(ctx, E.call, 'compact.fork')[0]
  if (fork && fork.f.result === 'nothing-to-fork') out.pass(`${id}.fork`, 'compact.fork result=nothing-to-fork', brief(fork))
  else out.fail(`${id}.fork`, 'expected compact.fork result=nothing-to-fork', fork ? brief(fork) : `no compact.fork line for call ${E.call} (path=${E.f.path ?? '-'})`)
  const ret = callLines(ctx, E.call, 'compact.return')[0]
  if (ret && matches(ret, { kind: 'fallback', nextResult: 'compacted', pointerAdded: 'true' })) out.pass(`${id}.return`, 'compact.return kind=fallback nextResult=compacted pointerAdded=true', brief(ret))
  else out.fail(`${id}.return`, 'expected compact.return kind=fallback nextResult=compacted pointerAdded=true', ret ? brief(ret) : 'no compact.return line')
  await fallbackTranscript(ctx, out, id)
}

async function checkForcedFallback(ctx, out, id, envName, overrideValue) {
  const ov = ev(ctx, 'test.override', { env: envName })[0]
  if (ov && (overrideValue === null || ov.f.value === overrideValue)) out.pass(`${id}.override`, `the override ${envName}=${ov.f.value} is logged`, L(ov))
  else out.fail(`${id}.override`, `no test.override line for ${envName}${overrideValue ? `=${overrideValue}` : ''}`, ev(ctx, 'test.override').map(brief).join(' | ') || 'none')
  const E = ev(ctx, 'compact.entry')[0]
  if (!E) return out.fail(`${id}.entry`, 'the typed /compact did not reach the hook', `pane: ${paneTail(ctx)}`)
  out.pass(`${id}.entry`, 'the typed /compact reached the hook', brief(E))
  return E
}

async function checkL3c(ctx, out, id, value) {
  const E = await checkForcedFallback(ctx, out, id, 'AUTO_COMPACT_TEST_FORCE_REPLY', value)
  if (!E) return
  const fork = callLines(ctx, E.call, 'compact.fork')[0]
  if (fork && fork.f.validHandoff === 'false') out.pass(`${id}.fork`, `compact.fork validHandoff=false (result=${fork.f.result ?? '-'})`, brief(fork))
  else out.fail(`${id}.fork`, 'expected compact.fork validHandoff=false', brief(fork))
  const ret = callLines(ctx, E.call, 'compact.return')[0]
  if (ret && matches(ret, { kind: 'fallback', pointerAdded: 'true', nextResult: 'compacted' })) out.pass(`${id}.return`, 'compact.return kind=fallback pointerAdded=true nextResult=compacted', brief(ret))
  else out.fail(`${id}.return`, 'expected compact.return kind=fallback pointerAdded=true nextResult=compacted', brief(ret))
  const toast = toastSightings(ctx, TOAST_RE)
  if (toast.length) out.info(`${id}.toast`, `fallback toast text seen in snapshots: ${toast.slice(0, 3).join(' || ')}`)
  else out.info(`${id}.toast`, 'no fallback toast seen in the tick snapshots (toasts are transient; ticks are every 0.5 s and keep only changed panes)')
  await fallbackTranscript(ctx, out, id)
}

async function checkL3d(ctx, out) {
  const id = 'L3d'
  const E = await checkForcedFallback(ctx, out, id, 'AUTO_COMPACT_TEST_HANDOFF_TIMEOUT_MS', null)
  if (!E) return
  const fork = callLines(ctx, E.call, 'compact.fork')[0]
  if (fork && fork.f.validHandoff === 'true' && fork.f.abortBy === 'none') {
    return out.info(`${id}.too-fast`, 'the fork finished inside the timeout; rerun with a shorter L3D_TIMEOUT_MS', brief(fork))
  }
  if (fork && matches(fork, { result: 'aborted', abortBy: 'timer' })) out.pass(`${id}.fork`, 'compact.fork result=aborted abortBy=timer', brief(fork))
  else out.fail(`${id}.fork`, 'expected compact.fork result=aborted abortBy=timer', brief(fork))
  const ret = callLines(ctx, E.call, 'compact.return')[0]
  if (ret && matches(ret, { kind: 'fallback', pointerAdded: 'true' })) out.pass(`${id}.return`, 'compact.return kind=fallback pointerAdded=true', brief(ret))
  else out.fail(`${id}.return`, 'expected compact.return kind=fallback pointerAdded=true', brief(ret))
  await fallbackTranscript(ctx, out, id)
}

function checkL3e(ctx, out) {
  const id = 'L3e'
  const E = ev(ctx, 'compact.entry', { path: 'fork' })[0]
  if (!E) return out.fail(`${id}.entry`, 'the typed /compact did not reach a fork', `entries: ${ev(ctx, 'compact.entry').map(brief).join(' | ') || 'none'}; pane: ${paneTail(ctx)}`)
  const fork = callLines(ctx, E.call, 'compact.fork')[0]
  if (fork && (fork.f.abortBy === 'none') && fork.f.validHandoff === 'true') {
    return out.info(`${id}.too-fast`, 'the fork finished before Escape landed; rerun', `${brief(fork)}; escape mark ${iso(ctx.marks.escape?.[0])}`)
  }
  if (fork && fork.f.abortBy === 'external') out.pass(`${id}.fork`, 'compact.fork abortBy=external', brief(fork))
  else out.fail(`${id}.fork`, 'expected compact.fork abortBy=external', brief(fork))
  const ret = callLines(ctx, E.call, 'compact.return')[0]
  if (ret && matches(ret, { kind: 'skip-aborted', nextResult: 'none' })) out.pass(`${id}.return`, 'compact.return kind=skip-aborted nextResult=none', brief(ret))
  else out.fail(`${id}.return`, 'expected compact.return kind=skip-aborted nextResult=none', brief(ret))
  const escMs = ctx.marks.escape?.[0] ?? null
  const tr = loadTranscript(ctx)
  // A second compact.entry means the message typed after the Escape ran as a compaction: the host puts "/compact " back
  // into the input box after Escape, so a driver that does not clear the box submits "/compact <its text>".
  const second = ev(ctx, 'compact.entry').find((r) => r.call !== E.call)
  const appended = /\/compact\s+Reply with exactly: STILL-WORKS-3E/.test(Object.values(ctx.panes).join('\n'))
  const driverNote = second || appended
    ? ` DRIVER BUG, not the plugin: the follow-up message was submitted as "/compact Reply with exactly: STILL-WORKS-3E", a second compaction (${[second ? `${L(second)} compact.entry call=${second.call}` : null, appended ? 'the pane shows the line' : null].filter(Boolean).join('; ')}), because the host puts "/compact " back into the input box after Escape and the driver did not clear it`
    : ''
  if (!tr) out.fail(`${id}.no-boundary`, 'no transcript to read', ctx.facts.transcript ?? 'transcript unset')
  else {
    const bs = tr.rows.filter((x) => isBoundary(x.r) && (escMs === null || (rowTs(x) ?? 0) >= escMs - 1000))
    if (bs.length === 0) out.pass(`${id}.no-boundary`, 'no compact boundary row was added after the Escape', `${tr.rows.filter((x) => isBoundary(x.r)).length} boundary row(s) in the whole transcript`)
    else out.fail(`${id}.no-boundary`, 'a compact boundary row was added after the Escape', `${bs.map((x) => `row:${x.i} at ${iso(rowTs(x))}`).join(', ')}.${driverNote}`)
  }
  const toast = toastSightings(ctx, TOAST_RE, escMs)
  if (toast.length === 0) out.pass(`${id}.no-toast`, 'no fallback toast in the tick snapshots after the Escape')
  else out.fail(`${id}.no-toast`, 'a fallback-looking toast appeared after the Escape', toast.slice(0, 3).join(' || '))
  // the session still works
  if (tr) {
    const a = answerAfterPrompt(tr, 'Reply with exactly: STILL-WORKS-3E', 'STILL-WORKS-3E')
    if (a.answer) out.pass(`${id}.still-works`, 'a message after the Escape got its reply', `prompt row:${a.prompt.i}, reply row:${a.answer.i}`)
    else if ((ctx.panes.t2 ?? '').split('STILL-WORKS-3E').length > 2) out.pass(`${id}.still-works`, 'a message after the Escape got its reply (pane; not in the transcript)', 'pane-t2.txt')
    else if (ctx.facts.t2_skipped) out.fail(`${id}.still-works`, 'no message was sent after the Escape, so the session could not be shown to still work', ctx.facts.t2_skipped)
    else out.fail(`${id}.still-works`, 'no reply to the message sent after the Escape', `${a.prompt ? `prompt row:${a.prompt.i}` : 'the prompt is not in the transcript'}.${driverNote}`)
  }
}

// ---------------------------------------------------------------------------------------------
// L6
// ---------------------------------------------------------------------------------------------
const THRASH_RE = /Autocompact is thrashing/

/** The host's own message when the context refills to the limit within a few turns of the last compact, several times in a row. */
function thrashRow(tr) {
  if (!tr) return null
  return tr.rows.find((x) => isAssistantText(x.r) && THRASH_RE.test(assistantTextOf(x.r))) ?? null
}

function checkL6(ctx, out) {
  const id = 'L6a'
  const thrashTr = loadTranscript(ctx)
  const thrash = thrashRow(thrashTr)
  const thrashPane = [...Object.entries(ctx.panes)].find(([, v]) => THRASH_RE.test(v))
  if (thrash) out.info(`${id}.thrash`, 'HOST THRASH GUARD stopped the turn: the transcript holds the host\'s "Autocompact is thrashing: the context refilled to the limit within 3 turns of the previous compact" message in place of a reply. Re-size the run (smaller chunks, so that consecutive compactions are at least 4 model requests apart); this is not a plugin result', `row:${thrash.i}`)
  else if (thrashPane) out.info(`${id}.thrash`, 'HOST THRASH GUARD message seen in a pane snapshot (not in the transcript): the host stopped the turn, not the plugin', `pane-${thrashPane[0]}.txt`)
  const entries = ev(ctx, 'compact.entry', { trigger: 'auto' })
  if (entries.length === 0) return out.fail(`${id}.entry`, 'no compact.entry trigger=auto (the engine did not compact; the window or the chunks are too small)', `entries: ${ev(ctx, 'compact.entry').map(brief).join(' | ') || 'none'}`)
  const first = entries[0]
  if (matches(first, { path: 'fork', turnCount: '0' })) out.pass(`${id}.first`, 'the first engine compaction: path=fork turnCount=0', brief(first))
  else out.fail(`${id}.first`, 'expected the first engine compaction to have path=fork turnCount=0', brief(first))
  const gather = callLines(ctx, first.call, 'compact.gather')[0]
  if (gather && num(gather.f.suffixCount) > 0 && num(gather.f.toolResultCount) > 0) out.pass(`${id}.gather`, 'compact.gather suffixCount>0 toolResultCount>0 (a mid-turn compaction)', brief(gather))
  else out.fail(`${id}.gather`, 'expected compact.gather suffixCount>0 toolResultCount>0', brief(gather))
  const ret1 = callLines(ctx, first.call, 'compact.return')[0]
  if (ret1) out.info(`${id}.first-return`, `first compaction returned kind=${ret1.f.kind ?? '-'} messages=${ret1.f.messages ?? '-'}`, brief(ret1))

  const second = entries[1]
  if (!second) out.info(`${id}.second`, `no second compaction in the turn; add chunk files (more of them, each small enough that consecutive compactions stay 4 or more model requests apart: bigger files trip the host's thrash guard) to reach the per-turn fallback (Neon's unit tests also cover it); ${entries.length} auto compaction(s) in the log`)
  else {
    if (matches(second, { path: 'loop-guard-fallback', turnCount: '1' })) out.pass(`${id}.second`, 'the second compaction: path=loop-guard-fallback turnCount=1', brief(second))
    else out.fail(`${id}.second`, 'expected the second compaction to have path=loop-guard-fallback turnCount=1', brief(second))
    const ret = callLines(ctx, second.call, 'compact.return')[0]
    if (ret && ret.f.kind === 'fallback') out.pass(`${id}.second-return`, 'the second compaction returned kind=fallback', brief(ret))
    else out.fail(`${id}.second-return`, 'expected compact.return kind=fallback for the second compaction', brief(ret))
    if (entries.length > 2) out.info(`${id}.more`, `${entries.length} engine compactions in the log: ${entries.map((e) => `${L(e)} path=${e.f.path} turnCount=${e.f.turnCount}`).join('; ')}`)
  }

  const tr = needTranscript(ctx, out, `${id}.transcript`)
  if (!tr) return
  const B = firstBoundary(tr)
  if (!B) return out.fail(`${id}.boundary`, 'no compact_boundary row in the transcript', `${tr.path}`)
  // how far apart the engine's compactions were, in model requests: the host stops the turn (thrash guard) when the
  // context refills within 3 turns of the last compact, 3 times in a row, so the run is sized for 4 or more
  const bounds = tr.rows.filter((x) => isBoundary(x.r))
  if (bounds.length >= 2) {
    const reqId = (r) => r.requestId ?? r.message?.id ?? null
    const gaps = bounds.slice(1).map((b, k) => new Set(tr.rows.filter((x) => x.i > bounds[k].i && x.i < b.i && x.r.type === 'assistant' && reqId(x.r)).map((x) => reqId(x.r))).size)
    const low = gaps.filter((g) => g < 4).length
    out.info(`${id}.spacing`, `model requests between consecutive compact boundaries: ${gaps.join(', ')}${low ? `; ${low} of ${gaps.length} below the 4 the run is sized for, so the host thrash guard may fire (chunks too big?)` : '; all 4 or more'}`, `boundary rows ${bounds.map((x) => x.i).join(',')}`)
  }
  const chunkReads = tr.rows
    .filter((x) => x.r.type === 'assistant' && Array.isArray(x.r.message?.content))
    .flatMap((x) =>
      x.r.message.content
        .filter((b) => b && b.type === 'tool_use' && b.name === 'Read')
        .map((b) => {
          const m = /chunks\/p(\d+)\.txt/.exec(b.input?.file_path ?? '')
          return m ? { i: x.i, n: Number(m[1]) } : null
        })
        .filter(Boolean),
    )
  const before = chunkReads.filter((c) => c.i < B.i)
  const afterR = chunkReads.filter((c) => c.i > B.i)
  const maxBefore = before.reduce((a, c) => Math.max(a, c.n), 0)
  const later = afterR.filter((c) => c.n > maxBefore)
  if (later.length > 0) out.pass(`${id}.continued`, `the turn went on after the first boundary: Read of p${[...new Set(later.map((c) => c.n))].join(',p')} (before it the highest was p${maxBefore})`, `boundary row:${B.i}, rows ${later.slice(0, 4).map((c) => c.i).join(',')}`)
  else out.fail(`${id}.continued`, 'no Read of a later chunk file after the first boundary', `boundary row:${B.i}; reads before: ${before.map((c) => `p${c.n}`).join(',') || 'none'}; after: ${afterR.map((c) => `p${c.n}`).join(',') || 'none'}`)

  // the final reply of the reading turn
  const expected = (readIf(path.join(ctx.runDir, 'expected-last-line.txt')) ?? '').trim()
  const token = (ctx.facts.last_token ?? expected.split(' ').pop() ?? '').trim()
  const turn2 = tr.rows.find((x) => isUserMsg(x.r) && rowText(x.r).trim().startsWith('Read chunks/p1.txt'))
  const nextQ = tr.rows.find((x) => isUserMsg(x.r) && rowText(x.r).trim().startsWith('What is the CLAUDE.md codeword'))
  if (!turn2) out.fail(`${id}.final`, 'the reading prompt is not in the transcript', tr.path)
  else {
    const replies = tr.rows.filter((x) => x.i > turn2.i && (!nextQ || x.i < nextQ.i) && isAssistantText(x.r))
    const last = replies[replies.length - 1]
    const hit = token && replies.find((x) => assistantTextOf(x.r).includes(token))
    if (hit) {
      const full = expected && assistantTextOf(hit.r).replace(/\s+/g, ' ').includes(expected.replace(/\s+/g, ' '))
      out.pass(`${id}.final`, `the final reply contains the last chunk's last line${full ? '' : ` (the unique token ${token}; not the whole line)`}`, `row:${hit.i}`)
    } else out.fail(`${id}.final`, `${thrash ? 'HOST THRASH GUARD stopped the turn, so ' : ''}the final reply of the reading turn does not contain ${token || 'the last chunk’s last line'}`, last ? `last assistant text row:${last.i}: ${assistantTextOf(last.r).slice(0, 160).replace(/\n/g, ' ')}` : 'no assistant text after the reading prompt')
  }

  // CLAUDE.md and the skill after compaction
  const cm = answerAfterPrompt(tr, 'What is the CLAUDE.md codeword', 'CLAUDEMD-OTTER-5521')
  if (cm.answer) out.pass(`${id}.claudemd`, 'the answer after compaction contains CLAUDEMD-OTTER-5521', `prompt row:${cm.prompt.i}, answer row:${cm.answer.i}`)
  else out.fail(`${id}.claudemd`, `${thrash ? 'HOST THRASH GUARD stopped the session (its message is the only reply), so ' : ''}the CLAUDE.md codeword CLAUDEMD-OTTER-5521 is not in the answer after compaction`, cm.prompt ? `no assistant text with it after prompt row:${cm.prompt.i}` : 'the question is not in the transcript')
  const sk = tr.rows.find((x) => isUserMsg(x.r) && rowText(x.r).trim().startsWith('What is the skill codeword'))
  if (!sk) out.info(`${id}.skill`, 'the skill question is not in the transcript')
  else {
    const a = tr.rows.find((x) => x.i > sk.i && isAssistantText(x.r))
    const text = a ? assistantTextOf(a.r).replace(/\s+/g, ' ').slice(0, 220) : '(no answer)'
    out.info(`${id}.skill`, `the skill codeword after compaction: ${a && assistantTextOf(a.r).includes('SKILL-CODEWORD-KESTREL-8830') ? 'REMEMBERED (SKILL-CODEWORD-KESTREL-8830 in the answer)' : 'NOT in the answer'}: "${text}"`, `prompt row:${sk.i}${a ? `, answer row:${a.i}` : ''}`)
  }
}

// ---------------------------------------------------------------------------------------------
// table and entry point
// ---------------------------------------------------------------------------------------------
export const CHECKS = {
  L1a: checkL1a,
  L1b: checkL1b,
  L1c: checkL1c,
  L2a: checkL2a,
  L2b: checkL2b,
  L2c: checkL2c,
  L2d: checkL2d,
  L2e: checkL2e,
  L3a: (ctx, out) => checkNothingToForkAfterClear(ctx, out, 'L3a'),
  L3b: (ctx, out) => checkNothingToFork(ctx, out, 'L3b'),
  L3c: (ctx, out) => checkL3c(ctx, out, 'L3c', 'not-handoff'),
  L3c2: (ctx, out) => checkL3c(ctx, out, 'L3c2', 'empty'),
  L3d: checkL3d,
  L3e: checkL3e,
  L6a: checkL6,
}

/** Runs the common checks and the test's checks on a loaded run; returns the result list. */
export async function runChecks(testId, ctx) {
  const out = makeOut()
  commonChecks(ctx, out)
  const fn = CHECKS[testId]
  if (!fn) out.fail('check', `unknown test id ${testId}`, `known: ${Object.keys(CHECKS).join(' ')}`)
  else {
    try {
      await fn(ctx, out)
    } catch (e) {
      out.fail(`${testId}.error`, 'the grader itself threw', String(e?.stack ?? e).split('\n').slice(0, 3).join(' | '))
    }
  }
  return out.results
}

async function main() {
  const [testId, runDir] = process.argv.slice(2)
  if (!testId || !runDir) {
    console.error('usage: bun check.mjs <test-id> <run-dir>   (test ids: ' + Object.keys(CHECKS).join(' ') + ')')
    process.exit(2)
  }
  const ctx = loadRun(runDir)
  const results = await runChecks(testId, ctx)
  for (const r of results) console.log(formatResult(r))
  const fails = results.filter((r) => r.status === 'FAIL').length
  const passes = results.filter((r) => r.status === 'PASS').length
  console.log(`${fails === 0 ? 'RESULT PASS' : 'RESULT FAIL'} ${testId}: ${passes} pass, ${fails} fail, ${results.length - passes - fails} info`)
  process.exit(fails > 0 ? 1 : 0)
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) await main()
