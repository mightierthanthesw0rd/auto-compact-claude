// Run with: node tests/e2e/check.test.mjs  (exit 0 when all pass)
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { check, exitCode } from './check.mjs'

const f = (n) => readFileSync(new URL(`./fixtures/${n}`, import.meta.url), 'utf8')
const [dbg, hand, tr] = [f('sample-debug.log'), f('sample-handoff.md'), f('sample-transcript.jsonl')]
const status = (o, n) => o.res.find((r) => r.n === n).status

const ok = check(dbg, hand, tr)
assert.equal(ok.id, '7f3a', 'picks the first load id with an ask, not the decoy block')
assert.deepEqual(ok.res.map((r) => r.status), Array(9).fill('PASS'))
assert.equal(exitCode(ok), 0)

const noBox = check(dbg.split('\n').filter((l) => !/id=7f3a kind=box/.test(l)).join('\n'), hand, tr)
assert.equal(status(noBox, 6), 'FAIL')
assert.equal(exitCode(noBox), 1)

assert.equal(status(check(dbg, hand + '\nE2E-HOLD-TEST reply with the one word received\n', tr), 7), 'FAIL')
const noHook = tr.split('\n').filter((l) => !l.includes('"attachment"')).join('\n')
assert.equal(status(check(dbg, hand, noHook), 4), 'NOT-RECORDED')
assert.equal(exitCode(check(dbg, hand, noHook)), 0, 'condition 4 does not gate the exit code')

console.log('check.test.mjs: all passed')
