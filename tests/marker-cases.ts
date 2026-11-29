import type { Markers } from '../hooks/lib/markers'

const P = '/private/tmp/s/auto-compact/handoff.md'
const Q = '/private/tmp/t/auto-compact/handoff.md'
const READY = `HANDOFF-READY: ${P} (40 lines)`
const none: Markers = { memoryWritten: [] }

export type MarkerCase = { name: string; reply: string; reply_expect: Markers; hook_expect: string | null; ref: string }

export const MARKER_CASES: MarkerCase[] = [
  { name: 'plain ready', reply: READY, reply_expect: { handoffReady: { path: P, lines: 40 }, memoryWritten: [] }, hook_expect: P, ref: 'ref 1.8' },
  { name: 'ready after prose line', reply: `Done.\n${READY}`, reply_expect: { handoffReady: { path: P, lines: 40 }, memoryWritten: [] }, hook_expect: P, ref: 'ref 1.8 line rule' },
  { name: 'path with spaces (Review Focus 2)', reply: 'HANDOFF-READY: /private/tmp/a b/auto-compact/handoff.md (3 lines)',
    reply_expect: { handoffReady: { path: '/private/tmp/a b/auto-compact/handoff.md', lines: 3 }, memoryWritten: [] }, hook_expect: '/private/tmp/a b/auto-compact/handoff.md', ref: 'ref 1.8 table, greedy path' },
  { name: 'one line still says lines', reply: `HANDOFF-READY: ${P} (1 lines)`, reply_expect: { handoffReady: { path: P, lines: 1 }, memoryWritten: [] }, hook_expect: P, ref: 'ref 1.8 table' },
  { name: 'missing word lines', reply: `HANDOFF-READY: ${P} (1)`, reply_expect: none, hook_expect: null, ref: 'ref 1.8 table' },
  { name: 'singular line is not a match', reply: `HANDOFF-READY: ${P} (1 line)`, reply_expect: none, hook_expect: null, ref: 'ref 1.8 table' },
  { name: 'trailing spaces trimmed', reply: `${READY}   `, reply_expect: { handoffReady: { path: P, lines: 40 }, memoryWritten: [] }, hook_expect: P, ref: 'ref 1.8 trimEnd' },
  { name: 'windows line endings', reply: `Done.\r\n${READY}\r\n`, reply_expect: { handoffReady: { path: P, lines: 40 }, memoryWritten: [] }, hook_expect: P, ref: 'ref 1.8 split on \\r?\\n' },
  { name: 'two ready lines: reply first, hook last valid', reply: `${READY}\nHANDOFF-READY: ${Q} (7 lines)`,
    reply_expect: { handoffReady: { path: P, lines: 40 }, memoryWritten: [] }, hook_expect: Q, ref: 'ref 1.8 first wins; ref 1.15 last valid marker' },
  { name: 'last ready invalid: hook uses earlier valid', reply: `${READY}\nHANDOFF-READY: /t/handoff.md (7 lines)`,
    reply_expect: { handoffReady: { path: P, lines: 40 }, memoryWritten: [] }, hook_expect: P, ref: 'ref 1.15 path must be valid' },
  { name: 'only ready is invalid path', reply: 'HANDOFF-READY: /t/handoff.md (7 lines)',
    reply_expect: { handoffReady: { path: '/t/handoff.md', lines: 7 }, memoryWritten: [] }, hook_expect: null, ref: 'ref 1.15 (hook) vs 1.8 (reply parser does not check path)' },
  { name: 'three-backtick fence ignores marker', reply: '```\n' + READY + '\n```', reply_expect: none, hook_expect: null, ref: 'ref 1.8 fence' },
  { name: 'marker after closed fence counts', reply: '```\nx\n```\n' + READY, reply_expect: { handoffReady: { path: P, lines: 40 }, memoryWritten: [] }, hook_expect: P, ref: 'ref 1.8 fence toggles' },
  { name: 'four-backtick fence ignores marker', reply: '````\n' + READY + '\n````', reply_expect: none, hook_expect: null, ref: 'ref 1.8: line starts with three backticks' },
  // known limit: docs/deviations.md entry 1 (`~~~` not recognised), so the marker is NOT ignored
  { name: 'tilde fence not recognised (known limit)', reply: '~~~\n' + READY + '\n~~~', reply_expect: { handoffReady: { path: P, lines: 40 }, memoryWritten: [] }, hook_expect: P, ref: 'docs/deviations.md entry 1' },
  { name: 'quote ignores marker', reply: `> ${READY}`, reply_expect: none, hook_expect: null, ref: 'ref 1.8 quote' },
  { name: 'quote without space', reply: `>${READY}`, reply_expect: none, hook_expect: null, ref: 'ref 1.8 quote' },
  { name: 'mid-sentence', reply: `I wrote it. ${READY}`, reply_expect: none, hook_expect: null, ref: 'ref 1.8 column 0' },
  { name: 'leading whitespace', reply: ` ${READY}`, reply_expect: none, hook_expect: null, ref: 'ref 1.8 column 0' },
  { name: 'markdown link', reply: `[${READY}](http://x)`, reply_expect: none, hook_expect: null, ref: 'ref 1.8 column 0' },
  { name: 'not-now', reply: 'NOT-NOW: mid-edit', reply_expect: { notNow: { reason: 'mid-edit' }, memoryWritten: [] }, hook_expect: null, ref: 'ref 1.8 table' },
  { name: 'not-now reason cut to 300', reply: 'NOT-NOW: ' + 'x'.repeat(400), reply_expect: { notNow: { reason: 'x'.repeat(300) }, memoryWritten: [] }, hook_expect: null, ref: 'ref 1.8 table; 2.7' },
  { name: 'not-now first wins', reply: 'NOT-NOW: one\nNOT-NOW: two', reply_expect: { notNow: { reason: 'one' }, memoryWritten: [] }, hook_expect: null, ref: 'ref 1.8 table' },
  { name: 'not-now ignored when ready present', reply: `NOT-NOW: busy\n${READY}`, reply_expect: { handoffReady: { path: P, lines: 40 }, memoryWritten: [] }, hook_expect: P, ref: 'ref 1.8 table; 2.7' },
  { name: 'not-now in fence ignored', reply: '```\nNOT-NOW: busy\n```', reply_expect: none, hook_expect: null, ref: 'ref 1.8 fence' },
  { name: 'memory rule with colons', reply: 'MEMORY-WRITTEN: feedback.md: use a: b: c', reply_expect: { memoryWritten: [{ file: 'feedback.md', rule: 'use a: b: c' }] }, hook_expect: null, ref: 'ref 1.8 table, lazy file; L689' },
  { name: 'memory all collected in order', reply: 'MEMORY-WRITTEN: a.md: one\nMEMORY-WRITTEN: b.md: two',
    reply_expect: { memoryWritten: [{ file: 'a.md', rule: 'one' }, { file: 'b.md', rule: 'two' }] }, hook_expect: null, ref: 'ref 1.8 table' },
  { name: 'memory with ready', reply: `MEMORY-WRITTEN: a.md: r\n${READY}`,
    reply_expect: { handoffReady: { path: P, lines: 40 }, memoryWritten: [{ file: 'a.md', rule: 'r' }] }, hook_expect: P, ref: 'ref 1.8 table' },
  { name: 'memory in quote ignored', reply: '> MEMORY-WRITTEN: a.md: r', reply_expect: none, hook_expect: null, ref: 'ref 1.8 quote' },
  { name: 'no markers', reply: 'Nothing to report.', reply_expect: none, hook_expect: null, ref: 'ref 1.8' },
  { name: 'empty reply', reply: '', reply_expect: none, hook_expect: null, ref: 'ref 1.8' },
]
