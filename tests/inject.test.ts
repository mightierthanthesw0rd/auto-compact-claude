import { test, expect } from 'claude-code/testing'
import { INJECT_BUDGET_CHARS, NO_HANDOFF_NOTE, buildInjection, errorNote, findHandoffPath, injectionFor } from '../hooks/lib/inject-format.mjs'
import { INJECT_BUDGET_CHARS as TS_BUDGET } from '../hooks/lib/constants'
import { MARKER_CASES } from './marker-cases'

const row = (text: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ type: 'assistant', isSidechain: false, message: { role: 'assistant', content: [{ type: 'text', text }] }, ...extra })
const transcript = (...rows: string[]) => rows.join('\n') + '\n'

for (const c of MARKER_CASES) {
  test(`findHandoffPath: ${c.name} (${c.ref})`, () => {
    expect(findHandoffPath(transcript(row(c.reply)))).toBe(c.hook_expect)
  })
}

test('findHandoffPath skips sidechain rows and non-text items (ref 1.15)', () => {
  const P = '/t/auto-compact/handoff.md'
  const m = `HANDOFF-READY: ${P} (2 lines)`
  expect(findHandoffPath(transcript(row(m, { isSidechain: true })))).toBe(null)
  expect(findHandoffPath(transcript(JSON.stringify({ type: 'user', isSidechain: false, message: { role: 'user', content: m } })))).toBe(null)
  expect(findHandoffPath(transcript(JSON.stringify({ type: 'assistant', isSidechain: false, message: { content: [{ type: 'thinking', thinking: m }] } })))).toBe(null)
  expect(findHandoffPath(transcript(row(m), row('HANDOFF-READY: /t/auto-compact/handoff.md (9 lines)', { isSidechain: true })))).toBe(P)
})

const DIR = '/t/auto-compact'
const MTIME = Date.UTC(2026, 10, 29, 12, 0, 0)
const ISO = new Date(MTIME).toISOString()
const TP = '/t/transcript.jsonl'
const ptr = (name: string, path: string) => `[auto-compact] ${name} (${path}, written ${ISO}): read it before acting unless its full content is already in your context`
const fakeIo = (files: string[], tr: string, bad: Record<string, number | 'throw'> = {}) => ({
  readText: (p: string) => { if (p === TP) return tr; throw new Error('unexpected read ' + p) },
  exists: (p: string) => files.includes(p),
  mtimeMs: (p: string) => { const b = bad[p]; if (b === 'throw') throw new Error('stat'); return b ?? MTIME },
})
const withMarker = transcript(row(`HANDOFF-READY: ${DIR}/handoff.md (5 lines)`))
const input = (o: Record<string, unknown> = {}) => ({ source: 'compact', transcript_path: TP, ...o })

test('no valid marker (ref 1.15)', () => {
  expect(injectionFor(input(), fakeIo([], transcript(row('hi'))))).toBe(NO_HANDOFF_NOTE)
  expect(NO_HANDOFF_NOTE).toBe('no auto-compact handoff for this session')
})
test('handoff and rules exist: rules line first (ref 1.15)', () => {
  const io = fakeIo([`${DIR}/session-rules.md`, `${DIR}/handoff.md`], withMarker)
  expect(injectionFor(input(), io)).toBe(ptr('session-rules.md', `${DIR}/session-rules.md`) + '\n' + ptr('handoff.md', `${DIR}/handoff.md`))
})
test('handoff only (ref 1.15)', () => {
  expect(injectionFor(input(), fakeIo([`${DIR}/handoff.md`], withMarker))).toBe(ptr('handoff.md', `${DIR}/handoff.md`))
})
test('handoff missing, prev1 exists (ref 1.15)', () => {
  const io = fakeIo([`${DIR}/session-rules.md`, `${DIR}/handoff.prev1.md`], withMarker)
  expect(injectionFor(input(), io)).toBe(ptr('session-rules.md', `${DIR}/session-rules.md`) + '\n' +
    `handoff missing at ${DIR}/handoff.md; previous snapshot: ${DIR}/handoff.prev1.md`)
})
test('handoff missing, no prev1 (ref 1.15)', () => {
  expect(injectionFor(input(), fakeIo([], withMarker))).toBe(`handoff missing at ${DIR}/handoff.md`)
})
test('session-rules with invalid mtime or throwing stat is absent (ref 1.15)', () => {
  const f = [`${DIR}/session-rules.md`, `${DIR}/handoff.md`]
  const want = ptr('handoff.md', `${DIR}/handoff.md`)
  expect(injectionFor(input(), fakeIo(f, withMarker, { [`${DIR}/session-rules.md`]: NaN }))).toBe(want)
  expect(injectionFor(input(), fakeIo(f, withMarker, { [`${DIR}/session-rules.md`]: 'throw' }))).toBe(want)
})
test('source not compact or agent_id set prints nothing (ref 1.15)', () => {
  const io = fakeIo([`${DIR}/handoff.md`], withMarker)
  expect(injectionFor(input({ source: 'startup' }), io)).toBe(null)
  expect(injectionFor(input({ agent_id: 'a1' }), io)).toBe(null)
})
test('errors give the no-handoff note with message (ref 1.15)', () => {
  expect(errorNote(new Error('boom'))).toBe('no auto-compact handoff for this session (boom)')
  expect(errorNote('x'.repeat(50000)).length).toBeLessThanOrEqual(INJECT_BUDGET_CHARS)
})

const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
for (const pad of ['', 'a']) {
  test(`budget cut never splits a surrogate pair (pad "${pad}") (ref 1.15)`, () => {
    const out = buildInjection([{ name: 'handoff.md', path: '/' + pad + '😀'.repeat(8000), mtimeMs: MTIME }], undefined)
    expect(out.length).toBeLessThanOrEqual(10000)
    expect(out.length).toBeGreaterThan(9990)
    expect(lone.test(out)).toBe(false)
  })
}
test('budget constant equal in .mjs and .ts (ref 1.15)', () => {
  expect(INJECT_BUDGET_CHARS).toBe(10000)
  expect(TS_BUDGET).toBe(INJECT_BUDGET_CHARS)
})
