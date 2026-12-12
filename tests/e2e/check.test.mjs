// Run with: node tests/e2e/check.test.mjs  (exit 0 when all pass)
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { check, exitCode } from './check.mjs'

const f = (n) => readFileSync(new URL(`./fixtures/${n}`, import.meta.url), 'utf8')
const [dbg, hand, tr] = [f('sample-debug.log'), f('sample-handoff.md'), f('sample-transcript.jsonl')]
const status = (o, n) => o.res.find((r) => r.n === n).status

const ok = check(dbg, hand, tr)
assert.equal(ok.id, '7f3a', 'picks the first load id with an ask, not the decoy block')
assert.deepEqual(ok.res.map((r) => r.status), Array(10).fill('PASS'))
assert.equal(exitCode(ok), 0)

// An earlier run in the same debug file must not win over the run the transcript belongs to.
const earlier = 'x [DEBUG] [auto-compact] $.ui.log (to debug): dbg id=aaaa ev=countdown.done ph=COUNTDOWN>ASKING fx=banner,submitAsk\n'
const withSid = '{"type":"system","sessionId":"00000000-0000-0000-0000-000000000000"}\n' + tr
assert.equal(check(earlier + dbg, hand, withSid).id, '7f3a', 'picks the run whose handoff path names the transcript session')
assert.equal(check(earlier + dbg, hand, tr).id, 'aaaa', 'without a session id it falls back to the first run with an ask')

const noBox = check(dbg.split('\n').filter((l) => !/id=7f3a kind=box/.test(l)).join('\n'), hand, tr)
assert.equal(status(noBox, 6), 'FAIL')
assert.equal(exitCode(noBox), 1)

assert.equal(status(check(dbg, hand + '\nE2E-HOLD-TEST reply with the one word received\n', tr), 7), 'FAIL')
const noHook = tr.split('\n').filter((l) => !l.includes('"attachment"')).join('\n')
assert.equal(status(check(dbg, hand, noHook), 4), 'NOT-RECORDED')
assert.equal(exitCode(check(dbg, hand, noHook)), 0, 'condition 4 does not gate the exit code')

// 10: one reminder while paused, the /clear kept the pause, then the resume.
const reminder = (l) => /id=7f3a ev=turn\.complete ph=PAUSED>PAUSED .*fx=toast/.test(l)
const noReminder = dbg.split('\n').filter((l) => !reminder(l)).join('\n')
assert.equal(status(check(noReminder, hand, tr), 10), 'FAIL', 'no reminder')
const twice = dbg.split('\n').flatMap((l) => (reminder(l) ? [l, l] : [l])).join('\n')
assert.equal(status(check(twice, hand, tr), 10), 'FAIL', 'two reminders')
const noReset = dbg.split('\n').filter((l) => !/id=7f3a ev=reset /.test(l)).join('\n')
assert.equal(status(check(noReset, hand, tr), 10), 'FAIL', 'no reset that kept the pause')
const noResume = dbg.split('\n').filter((l) => !/id=7f3a ev=command\.pause ph=PAUSED>WATCH/.test(l)).join('\n')
assert.equal(status(check(noResume, hand, tr), 10), 'FAIL', 'no resume')
assert.equal(exitCode(check(noReminder, hand, tr)), 1)

console.log('check.test.mjs: all passed')
