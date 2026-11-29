import { test, expect } from 'claude-code/testing'
import { isHandoffPath, parseMarkers } from '../hooks/lib/markers'
import { MARKER_CASES } from './marker-cases'

for (const c of MARKER_CASES) {
  test(`parseMarkers: ${c.name} (${c.ref})`, () => {
    expect(JSON.parse(JSON.stringify(parseMarkers(c.reply)))).toEqual(c.reply_expect)
  })
}

// ref 1.8: isHandoffPath examples
const PATHS: [string, boolean][] = [
  ['/t/auto-compact/handoff.md', true],
  ['handoff.md', false],
  ['auto-compact/handoff.md', false],            // relative
  ['/t/handoff.md', false],                      // wrong parent
  ['/t/auto-compact/handoff.prev1.md', false],   // wrong last part
  ['/t/auto-compact/../x/handoff.md', false],    // .. segment
  ['/t/other/handoff.md', false],
  ['/t/auto-compact/x/handoff.md', false],
]
for (const [p, ok] of PATHS) test(`isHandoffPath ${p} (ref 1.8)`, () => { expect(isHandoffPath(p)).toBe(ok) })
