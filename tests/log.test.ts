// Task 2a (tests-first): tests for hooks/lib/log.ts against the locked v1.0.0 contract.
// Every line starts with `[auto-compact] load=<loadId> event=<eventName>` (plus
// `call=<callId>` on Path 2 lines), is single-line `key=value` pairs (newlines/CR
// sanitized), never logs user prompt text, and caps `reason`/`raw` at 200 chars.
// Written before the module exists; every assertion here is part of the contract.

import { describe, expect, test } from 'bun:test'
import {
  formatCompactEntryLine,
  formatCompactFilesLine,
  formatCompactForkLine,
  formatCompactGatherLine,
  formatCompactPrecomputeLine,
  formatCompactReturnLine,
  formatCompactUsageLine,
  formatLoadLine,
  formatTestOverrideLine,
  formatTriggerCheckEndLine,
  formatTriggerCheckStartLine,
  formatTriggerCommandLine,
  formatTriggerCountdownLine,
  formatTriggerLoopGuardLine,
  formatTriggerPauseLine,
  formatTriggerResetLine,
  formatTriggerStateLine,
} from '../hooks/lib/log'

const LOAD = '7f3a'
const CALL = 'c2'

// One representative line per formatter. Free-text fields (reason, raw, detail, error)
// deliberately carry newlines and CRs to exercise sanitization.
type LineCase = { name: string; path2: boolean; line: string }

const LINE_CASES: LineCase[] = [
  {
    name: 'load',
    path2: false,
    line: formatLoadLine(LOAD, {
      version: '1.0.0',
      root: '/tmp/ac-test/auto-compact',
      surface: 'terminal',
      soft: 150_000,
      hard: 300_000,
      retryTurns: 3,
      retryMinutes: 5,
      countdownSeconds: 5,
      loopGuardTokens: 20_000,
    }),
  },
  {
    name: 'test.override',
    path2: false,
    line: formatTestOverrideLine(LOAD, 'AUTO_COMPACT_TEST_OVERRIDE', 'force'),
  },
  {
    name: 'trigger.state',
    path2: false,
    line: formatTriggerStateLine(LOAD, { from: 'WATCH', to: 'COUNTDOWN', event: 'threshold.soft', tokens: 150_001, backoff: null }),
  },
  {
    name: 'trigger.loop_guard',
    path2: false,
    line: formatTriggerLoopGuardLine(LOAD, { action: 'baseline', tokens: 150_001, baseline: 140_000, guard: 20_000 }),
  },
  {
    name: 'trigger.countdown',
    path2: false,
    line: formatTriggerCountdownLine(LOAD, { action: 'start', seconds: 5, gen: 1, tokens: 150_001 }),
  },
  {
    name: 'trigger.check.start',
    path2: false,
    line: formatTriggerCheckStartLine(LOAD, { gen: 1, timeoutMs: 8_000 }),
  },
  {
    name: 'trigger.check.end',
    path2: false,
    line: formatTriggerCheckEndLine(LOAD, {
      gen: 1,
      result: 'safe',
      reason: 'ok\nwith newline\rhere',
      ms: 1_234,
      outputTokens: 57,
      raw: 'SAFE\nraw tail',
    }),
  },
  {
    name: 'trigger.command',
    path2: false,
    line: formatTriggerCommandLine(LOAD, { result: 'ran', failures: 0, detail: 'detail\nline' }),
  },
  {
    name: 'trigger.pause',
    path2: false,
    line: formatTriggerPauseLine(LOAD, { action: 'paused', failures: 3 }),
  },
  {
    name: 'trigger.reset',
    path2: false,
    line: formatTriggerResetLine(LOAD, { reason: 'manual\nreset', wasPaused: true }),
  },
  {
    name: 'compact.entry',
    path2: true,
    line: formatCompactEntryLine(LOAD, CALL, {
      trigger: 'auto',
      ownCompact: true,
      hasAgent: false,
      precompute: true,
      present: true,
      turnCount: 12,
      path: 'fork',
    }),
  },
  {
    name: 'compact.precompute',
    path2: true,
    line: formatCompactPrecomputeLine(LOAD, CALL, 'skip'),
  },
  {
    name: 'compact.usage',
    path2: true,
    line: formatCompactUsageLine(LOAD, CALL, { status: 'error', tokens: null, error: 'usage\nfailed' }),
  },
  {
    name: 'compact.gather',
    path2: true,
    line: formatCompactGatherLine(LOAD, CALL, {
      hasScratchpad: true,
      rulesChars: 512,
      git: 'ok',
      unseenCount: 3,
      unseenChars: 900,
      unseenCut: false,
      suffixCount: 2,
      toolResultCount: 2,
    }),
  },
  {
    name: 'compact.fork',
    path2: true,
    line: formatCompactForkLine(LOAD, CALL, {
      ms: 42_000,
      result: 'ok',
      abortBy: 'none',
      replyChars: 3_000,
      outputTokens: 800,
      delimiterFound: true,
      part1Chars: 2_000,
      part2Chars: 1_000,
      part2Usable: true,
      validHandoff: true,
    }),
  },
  {
    name: 'compact.files',
    path2: true,
    line: formatCompactFilesLine(LOAD, CALL, { rotation: 'skipped', handoff: 'error', rules: 'kept', error: 'e1\ne2' }),
  },
  {
    name: 'compact.return',
    path2: true,
    line: formatCompactReturnLine(LOAD, CALL, {
      kind: 'fallback',
      messages: 1,
      reason: 'why\nbecause',
      nextResult: 'skip',
      pointerAdded: false,
    }),
  },
]

const PREFIX = `[auto-compact] load=${LOAD} event=`

const eventNameOf = (line: string): string => {
  expect(line.startsWith(PREFIX)).toBe(true)
  const rest = line.slice(PREFIX.length)
  const sp = rest.indexOf(' ')
  return sp === -1 ? rest : rest.slice(0, sp)
}

// Extracts the value of a single-token `key=value` pair (no spaces in the value).
const token = (line: string, key: string): string | null => line.match(new RegExp(`${key}=(\\S+)`))?.[1] ?? null

describe('line shape (all 17 formatters)', () => {
  test('every formatter starts with the locked prefix', () => {
    expect(LINE_CASES).toHaveLength(17)
    for (const c of LINE_CASES) {
      expect(c.line.startsWith(PREFIX)).toBe(true)
    }
  })

  test('every line carries its exact schema event name, and all 17 names are distinct', () => {
    const names = LINE_CASES.map((c) => eventNameOf(c.line))
    expect(names).toEqual(LINE_CASES.map((c) => c.name))
    expect(new Set(names).size).toBe(17)
  })

  test('trigger.state carries cause= instead of duplicating event=', () => {
    const line = formatTriggerStateLine(LOAD, {
      from: 'idle',
      to: 'countdown',
      event: 'turn.complete',
      tokens: 205_000,
      backoff: null,
    })
    expect(line.match(/\bevent=/g)).toHaveLength(1)
    expect(line).toContain('event=trigger.state')
    expect(line).toContain('cause=turn.complete')
  })

  test('no line contains a newline or CR, even when inputs carried them', () => {
    for (const c of LINE_CASES) {
      expect(c.line.includes('\n')).toBe(false)
      expect(c.line.includes('\r')).toBe(false)
    }
  })

  test('Path 2 lines carry call=<callId>; Path 1 lines do not', () => {
    for (const c of LINE_CASES) {
      if (c.path2) {
        expect(c.line).toContain(`call=${CALL}`)
      } else {
        expect(c.line.includes('call=')).toBe(false)
      }
    }
  })

  test('no formatter emits a key containing "token" (host debug-log scrubber redacts those)', () => {
    for (const c of LINE_CASES) {
      const keys = c.line
        .replace(/^\[auto-compact\]\s+/, '')
        .split(' ')
        .map((pair) => pair.split('=')[0] ?? '')
      for (const key of keys) {
        expect(key.toLowerCase().includes('token')).toBe(false)
      }
    }
  })
})

describe('formatLoadLine', () => {
  test('includes version, root and every config threshold including loopGuard', () => {
    const line = formatLoadLine(LOAD, {
      version: '1.0.0',
      root: '/tmp/ac-test/auto-compact',
      surface: 'terminal',
      soft: 150_000,
      hard: 300_000,
      retryTurns: 3,
      retryMinutes: 5,
      countdownSeconds: 5,
      loopGuardTokens: 20_000,
    })
    expect(line).toContain('version=1.0.0')
    expect(line).toContain('root=/tmp/ac-test/auto-compact')
    expect(line).toContain('surface=terminal')
    expect(line).toContain('soft=150000')
    expect(line).toContain('hard=300000')
    expect(line).toContain('retryTurns=3')
    expect(line).toContain('retryMinutes=5')
    expect(line).toContain('countdownSeconds=5')
    expect(line).toContain('loopGuard=20000')
  })

  test('a null surface never renders as "undefined"', () => {
    const line = formatLoadLine(LOAD, {
      version: '1.0.0',
      root: '/tmp/ac-test/auto-compact',
      surface: null,
      soft: 150_000,
      hard: 300_000,
      retryTurns: 3,
      retryMinutes: 5,
      countdownSeconds: 5,
      loopGuardTokens: 20_000,
    })
    expect(line.startsWith(PREFIX)).toBe(true)
    expect(line.includes('undefined')).toBe(false)
  })
})

describe('formatTestOverrideLine', () => {
  test('includes env and value', () => {
    const line = formatTestOverrideLine(LOAD, 'AUTO_COMPACT_TEST_OVERRIDE', 'force')
    expect(line).toContain('env=AUTO_COMPACT_TEST_OVERRIDE')
    expect(line).toContain('value=force')
  })
})

describe('formatCompactEntryLine', () => {
  test('includes trigger, ownCompact, path and turnCount', () => {
    const line = formatCompactEntryLine(LOAD, CALL, {
      trigger: 'manual',
      ownCompact: true,
      hasAgent: false,
      precompute: false,
      present: true,
      turnCount: 7,
      path: 'fork',
    })
    expect(line).toContain('trigger=manual')
    expect(line).toContain('ownCompact=')
    expect(line).toContain('path=fork')
    expect(line).toContain('turnCount=7')
    expect(line).toContain(`call=${CALL}`)
  })
})

describe('formatTriggerCheckEndLine caps and sanitization', () => {
  test('caps reason and raw at 200 chars and strips newlines', () => {
    const longReason = `r${'a'.repeat(299)}` // 300 chars, no spaces
    const longRaw = `y${'z'.repeat(299)}` // 300 chars, no spaces
    const line = formatTriggerCheckEndLine(LOAD, {
      gen: 2,
      result: 'no-answer',
      reason: longReason,
      ms: 9_001,
      outputTokens: null,
      raw: longRaw,
    })
    expect(line.includes('\n')).toBe(false)
    expect(line.includes('\r')).toBe(false)

    const reason = token(line, 'reason') ?? ''
    expect(reason.length).toBeGreaterThan(0)
    expect(reason.length).toBeLessThanOrEqual(200)
    const raw = token(line, 'raw') ?? ''
    expect(raw.length).toBeGreaterThan(0)
    expect(raw.length).toBeLessThanOrEqual(200)

    // Neither 201+ char run survives anywhere in the line.
    expect(line.includes('a'.repeat(201))).toBe(false)
    expect(line.includes('z'.repeat(201))).toBe(false)
  })

  test('newlines inside reason and raw are sanitized, not kept', () => {
    const line = formatTriggerCheckEndLine(LOAD, {
      gen: 2,
      result: 'not-now',
      reason: `first\nsecond\rthird`,
      ms: 10,
      outputTokens: null,
      raw: `a\nb\rc`,
    })
    expect(line.includes('\n')).toBe(false)
    expect(line.includes('\r')).toBe(false)
  })
})