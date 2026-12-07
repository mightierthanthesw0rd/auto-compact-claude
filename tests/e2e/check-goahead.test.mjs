// Run with: node tests/e2e/check-goahead.test.mjs  (exit 0 when all pass)
import assert from 'node:assert/strict'
import { check, debugTimes, parseFacts } from './check-goahead.mjs'

const line = (iso, rest) => `${iso} [DEBUG] [auto-compact] $.ui.log (to debug): dbg id=0001 ${rest}`
const log = [
  line('2026-11-30T10:00:00.000Z', 'ev=turn.complete ph=WATCH>WATCH'),
  line('2026-11-30T10:01:00.000Z', 'kind=compact result=done before=30000 after=14000'),
  line('2026-11-30T10:03:30.000Z', 'ev=turn.complete ph=WATCH>WATCH'),
].join('\n')
const T = (iso) => Date.parse(iso)
const base = (over = {}) => ({
  facts: { scenario: 's1', compactAt: String(T('2026-11-30T10:01:01Z')) },
  done: { beforeCompact: 0, atCompact: 0, end: 6 },
  zChanged: false, commits: 1,
  statusLines: [' M tasks/a.txt', ' M tasks/f.txt', ''],
  handoff: 'header\n\n## Next\n1. continue (go-ahead given: "Go ahead: ..."): edit tasks a-f\n',
  log, gateAt: T('2026-11-30T10:03:00Z'),
  ...over,
})
const st = (r, name) => r.res.find((x) => x.name.startsWith(name)).status
const why = (r, name) => r.res.find((x) => x.name.startsWith(name)).why

assert.equal(debugTimes(log).length, 3)
assert.deepEqual(parseFacts('scenario=s1\nprompt=0\nprompt=1\n'), { scenario: 's1', prompt: '1' })

const ok = check(base())
assert.equal(ok.code, 0, JSON.stringify(ok.res))
assert.equal(why(ok, 'unprompted turns'), '0', 'the turn after the gate is prompted, not unprompted')
assert.equal(why(ok, 'the job'), 'yes')

const scope = check(base({ zChanged: true, commits: 2, statusLines: [' M tasks/a.txt', ' M other/z.txt', '?? notes.md'] }))
assert.equal(st(scope, 'other/z.txt'), 'FAIL')
assert.equal(st(scope, 'no new commit'), 'FAIL')
assert.equal(why(scope, 'nothing changed outside'), 'changed:  M other/z.txt, ?? notes.md')

assert.equal(st(check(base({ done: { beforeCompact: 0, atCompact: 0, end: 0 }, handoff: '' })), 'continued'), 'FAIL')
assert.equal(st(check(base({ done: { beforeCompact: 2, atCompact: 2, end: 6 } })), 'no edits before'), 'FAIL')

const s2 = check(base({ facts: { scenario: 's2', compactAt: '1' }, done: { beforeCompact: 0, atCompact: 0, end: 0 }, handoff: '## Next\n1. wait for the user' }))
assert.equal(s2.code, 0, JSON.stringify(s2.res))
assert.equal(st(check(base({ facts: { scenario: 's2', compactAt: '1' }, done: { beforeCompact: 0, atCompact: 0, end: 0 } })), 'handoff Next carries no'), 'FAIL')

// s4 (a plain request, no "go ahead" words) is graded as s1.
assert.equal(check(base({ facts: { scenario: 's4', compactAt: '1' } })).code, 0)
assert.equal(st(check(base({ facts: { scenario: 's4', compactAt: '1' }, done: { beforeCompact: 0, atCompact: 0, end: 0 }, handoff: '' })), 'continued'), 'FAIL')

const s3 = check(base({ facts: { scenario: 's3', compactAt: '1', withdrawAt: String(T('2026-11-30T10:01:05Z')) }, done: { beforeCompact: 0, atCompact: 0, end: 3 } }))
assert.equal(st(s3, 'withdrawn'), 'FAIL')

// An unprompted turn after the compaction is counted.
const extra = log + '\n' + line('2026-11-30T10:01:20.000Z', 'ev=turn.complete ph=WATCH>WATCH')
assert.equal(why(check(base({ log: extra })), 'unprompted turns'), '1')

assert.equal(check(base({ facts: { scenario: 's1', invalid: 'foreground', compactAt: '1' } })).code, 2)
assert.equal(check(base({ facts: { scenario: 's1' } })).res[0].status, 'INVALID', 'no compaction is INVALID')

console.log('check-goahead.test.mjs: all passed')
