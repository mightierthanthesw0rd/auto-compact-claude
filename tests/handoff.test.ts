// Task 2a (tests-first): tests for core/handoff.ts against the locked v1.0.0 contract.
// Written before the module exists; every assertion here is part of the contract the
// implementation must satisfy. The module does not exist yet, so these tests fail on
// import until implementation lands.

import { describe, expect, test } from 'bun:test'
import {
  DELIMITER,
  EXPECTED_HANDOFF_HEADINGS,
  MIN_HANDOFF_CHARS,
  UNSEEN_MAX_CHARS,
  buildFallbackPointerMessage,
  buildHandoffMessage,
  buildHandoffPrompt,
  extractTrailing,
  isValidHandoff,
  parseSafetyVerdict,
  planRotation,
  splitHandoffReply,
} from '../core/handoff'
import type { HandoffPromptInputs, MinimalSessionMessage, MinimalToolResult, MinimalToolUse } from '../core/handoff'

const toolUse = (id: string, tool: string, input: Record<string, unknown> = {}): MinimalToolUse =>
  ({ tool_use_id: id, tool, input })
const toolResult = (id: string, text: string, isError = false): MinimalToolResult =>
  ({ tool_use_id: id, text, isError })
const user = (text: string, over: Partial<MinimalSessionMessage> = {}): MinimalSessionMessage =>
  ({ role: 'user', text, toolUses: [], ...over })
const assistant = (
  text: string,
  toolUses: readonly MinimalToolUse[] = [],
  over: Partial<MinimalSessionMessage> = {},
): MinimalSessionMessage => ({ role: 'assistant', text, toolUses, ...over })

describe('contract constants', () => {
  test('delimiter, caps and expected headings are exactly as locked', () => {
    expect(DELIMITER).toBe('=====SESSION-RULES.md=====')
    expect(UNSEEN_MAX_CHARS).toBe(20_000)
    expect(MIN_HANDOFF_CHARS).toBe(200)
    expect(EXPECTED_HANDOFF_HEADINGS).toEqual([
      'Task State',
      'In Flight',
      'Decisions Locked',
      'Awaiting User',
      'Next',
      'Pointers',
    ])
  })
})

describe('extractTrailing', () => {
  test('empty messages: turn-end with nothing unseen', () => {
    const x = extractTrailing([])
    expect(x.mode).toBe('turn-end')
    expect(x.midTurnSuffix).toEqual([])
    expect(x.unseenCount).toBe(0)
    expect(x.unseenText).toBe('')
    expect(x.unseenTruncated).toBe(false)
  })

  test('turn-end: one trailing assistant message after the last user message', () => {
    const msgs: MinimalSessionMessage[] = [user('Q1-TEXT'), assistant('A1-TEXT')]
    const x = extractTrailing(msgs)
    expect(x.mode).toBe('turn-end')
    expect(x.midTurnSuffix).toEqual([])
    expect(x.unseenCount).toBe(1)
    expect(x.unseenText).toContain('A1-TEXT')
    expect(x.unseenChars).toBe(x.unseenText.length)
    expect(x.unseenTruncated).toBe(false)
  })

  test('turn-end: several consecutive trailing assistant messages, chronological order', () => {
    const msgs: MinimalSessionMessage[] = [
      user('Q1-TEXT'),
      assistant('A1-TEXT'),
      assistant('A2-TEXT'),
      assistant('A3-TEXT'),
    ]
    const x = extractTrailing(msgs)
    expect(x.mode).toBe('turn-end')
    expect(x.midTurnSuffix).toEqual([])
    expect(x.unseenCount).toBe(3)
    const i1 = x.unseenText.indexOf('A1-TEXT')
    const i2 = x.unseenText.indexOf('A2-TEXT')
    const i3 = x.unseenText.indexOf('A3-TEXT')
    expect(i1).toBeGreaterThanOrEqual(0)
    expect(i2).toBeGreaterThan(i1)
    expect(i3).toBeGreaterThan(i2)
  })

  test('turn-end: trailing assistant message over the default cap is truncated', () => {
    const big = `x`.repeat(25_000)
    const msgs: MinimalSessionMessage[] = [user('Q1-TEXT'), assistant(big)]
    const x = extractTrailing(msgs)
    expect(x.mode).toBe('turn-end')
    expect(x.unseenTruncated).toBe(true)
    expect(x.unseenText.length).toBeLessThanOrEqual(UNSEEN_MAX_CHARS)
    expect(x.unseenText).toContain('[truncated]')
    // Not the whole original: more than the cap of it is never present.
    expect(x.unseenText.includes('x'.repeat(UNSEEN_MAX_CHARS + 1))).toBe(false)
  })

  test('turn-end: a custom maxUnseenChars caps unseenText', () => {
    const big = `b`.repeat(500)
    const msgs: MinimalSessionMessage[] = [user('Q1-TEXT'), assistant(big)]
    const x = extractTrailing(msgs, 100)
    expect(x.unseenTruncated).toBe(true)
    expect(x.unseenText.length).toBeLessThanOrEqual(100)
    expect(x.unseenText).toContain('[truncated]')
    expect(x.unseenText.includes('b'.repeat(101))).toBe(false)
  })

  test('turn-end: an earlier assistant+tool_result pair before the final exchange is not kept', () => {
    const msgs: MinimalSessionMessage[] = [
      user('q1'),
      assistant('thinking', [toolUse('tu-1', 'Read', { file_path: '/x/y.ts' })]),
      user('', { toolResults: [toolResult('tu-1', 'file-contents')] }),
      assistant('A-mid'),
      user('q2'),
      assistant('FINAL-ANSWER-TEXT'),
    ]
    const x = extractTrailing(msgs)
    expect(x.mode).toBe('turn-end')
    expect(x.midTurnSuffix).toEqual([])
    expect(x.unseenText).toContain('FINAL-ANSWER-TEXT')
  })

  test('mid-turn: one assistant tool call plus one trailing tool-result message', () => {
    const asst = assistant('calling a tool', [toolUse('tu-1', 'Read', { file_path: '/x/y.ts' })], {
      handle: 'h-asst-1',
    })
    const res = user('', { toolResults: [toolResult('tu-1', 'RESULT-ONE-TEXT')] })
    res.handle = 'h-res-1'
    const msgs: MinimalSessionMessage[] = [user('Q1-TEXT'), asst, res]
    const x = extractTrailing(msgs)
    expect(x.mode).toBe('mid-turn')
    // The exact original objects, handles preserved.
    expect(x.midTurnSuffix).toEqual([asst, res])
    expect(x.toolResultCount).toBe(1)
    // Tool info reaches the unseen text: the tool name and the result content.
    expect(x.unseenText).toContain('Read')
    expect(x.unseenText).toContain('RESULT-ONE-TEXT')
  })

  test('mid-turn: one tool call whose results are split across two trailing user messages', () => {
    const asst = assistant('calling a tool', [toolUse('tu-1', 'Read', { file_path: '/x/y.ts' })], {
      handle: 'h-asst-2',
    })
    const resA = user('', { toolResults: [toolResult('tu-1', 'RESULT-A-TEXT')] })
    resA.handle = 'h-res-a'
    const resB = user('', { toolResults: [toolResult('tu-1', 'RESULT-B-TEXT')] })
    resB.handle = 'h-res-b'
    const msgs: MinimalSessionMessage[] = [user('Q1-TEXT'), asst, resA, resB]
    const x = extractTrailing(msgs)
    expect(x.mode).toBe('mid-turn')
    expect(x.midTurnSuffix).toEqual([asst, resA, resB])
    expect(x.toolResultCount).toBe(2)
  })

  test('mid-turn: parallel tool calls on one assistant message, results on the trailing user message', () => {
    const asst = assistant(
      'calling two tools',
      [toolUse('tu-1', 'Read', { file_path: '/x/y.ts' }), toolUse('tu-2', 'Bash', { command: 'ls' })],
      { handle: 'h-asst-3' },
    )
    const res = user('', { toolResults: [toolResult('tu-1', 'RESULT-ONE-TEXT'), toolResult('tu-2', 'RESULT-TWO-TEXT')] })
    res.handle = 'h-res-3'
    const msgs: MinimalSessionMessage[] = [user('Q1-TEXT'), asst, res]
    const x = extractTrailing(msgs)
    expect(x.mode).toBe('mid-turn')
    expect(x.midTurnSuffix).toEqual([asst, res])
    expect(x.toolResultCount).toBe(2)
  })
})

describe('buildHandoffPrompt', () => {
  const FULL_TEMPLATE =
    'NOW={{NOW}}|TOKENS={{TOKENS}}|TRIGGER={{TRIGGER}}|' +
    'F_START{{FOCUS_BLOCK}}F_END|U_START{{UNSEEN_BLOCK}}U_END|' +
    'RULES={{SESSION_RULES}}|GIT={{GIT}}|FILE={{INSTRUCTIONS_FILE}}'

  const baseInputs: HandoffPromptInputs = {
    now: '2026-12-17T12:00:00Z',
    tokens: '42000',
    trigger: 'auto',
    sessionRules: 'RuleSentinel-7f: no force pushes',
    git: 'GitSentinel-7f: clean tree',
    instructionsFile: 'CLAUDE.md',
  }

  const between = (s: string, a: string, b: string): string => {
    const i = s.indexOf(a)
    const j = s.indexOf(b, i + a.length)
    return i === -1 || j === -1 ? '<markers missing>' : s.slice(i + a.length, j)
  }

  test('works with an arbitrary custom template (L5 swappability) and replaces all placeholders', () => {
    const out = buildHandoffPrompt(FULL_TEMPLATE, {
      ...baseInputs,
      focus: 'FocusSentinel-7f: finish the parser',
      unseenText: 'UnseenSentinel-7f: the user said hi',
    })
    expect(out).toContain('FocusSentinel-7f')
    expect(out).toContain('UnseenSentinel-7f')
    expect(out).toContain('RuleSentinel-7f')
    expect(out).toContain('GitSentinel-7f')
    expect(out).toContain('2026-12-17T12:00:00Z')
    expect(out).toContain('42000')
    expect(out).toContain('auto')
    // Zero leftover placeholders of any kind.
    expect(out.match(/\{\{[^{}]*\}\}/)).toBeNull()
  })

  test('omits the focus block when focus is absent or blank', () => {
    const absent = buildHandoffPrompt(FULL_TEMPLATE, baseInputs)
    expect(absent).not.toContain('FocusSentinel')
    expect(between(absent, 'F_START', 'F_END').trim()).toBe('')

    const blank = buildHandoffPrompt(FULL_TEMPLATE, { ...baseInputs, focus: '   \n ' })
    expect(blank).not.toContain('FocusSentinel')
    expect(between(blank, 'F_START', 'F_END').trim()).toBe('')
  })

  test('includes the focus text when focus is provided', () => {
    const out = buildHandoffPrompt(FULL_TEMPLATE, {
      ...baseInputs,
      focus: 'FocusSentinel-7f: finish the parser',
    })
    expect(between(out, 'F_START', 'F_END')).toContain('FocusSentinel-7f')
  })

  test('omits the unseen block when unseenText is absent or empty', () => {
    const absent = buildHandoffPrompt(FULL_TEMPLATE, baseInputs)
    expect(absent).not.toContain('UnseenSentinel')
    expect(between(absent, 'U_START', 'U_END').trim()).toBe('')

    const empty = buildHandoffPrompt(FULL_TEMPLATE, { ...baseInputs, unseenText: '' })
    expect(empty).not.toContain('UnseenSentinel')
    expect(between(empty, 'U_START', 'U_END').trim()).toBe('')
  })

  test('includes a labelled unseen block when unseenText is provided', () => {
    const out = buildHandoffPrompt(FULL_TEMPLATE, {
      ...baseInputs,
      unseenText: 'UnseenSentinel-7f: the user said hi',
    })
    const block = between(out, 'U_START', 'U_END')
    expect(block).toContain('UnseenSentinel-7f')
    // Labelled: the block carries more than the bare unseen text.
    expect(block.length).toBeGreaterThan('UnseenSentinel-7f: the user said hi'.length)
  })

  // M4: the unseen text is wrapped in <recent-messages> tags so a heading inside it
  // cannot be read as part of the handoff's own structure.
  test('M4 wraps the unseen text in <recent-messages> tags', () => {
    const out = buildHandoffPrompt(FULL_TEMPLATE, {
      ...baseInputs,
      unseenText: 'UnseenSentinel-7f: the user said hi',
    })
    const block = between(out, 'U_START', 'U_END')
    expect(block).toContain('<recent-messages>\nUnseenSentinel-7f: the user said hi\n</recent-messages>')
  })

  test('M4 a ## Next heading inside unseenText stays bounded inside the tags', () => {
    const out = buildHandoffPrompt(FULL_TEMPLATE, {
      ...baseInputs,
      unseenText: 'assistant said:\n## Next\nship the parser',
    })
    const open = out.indexOf('<recent-messages>')
    const close = out.indexOf('</recent-messages>')
    const heading = out.indexOf('## Next')
    expect(open).toBeGreaterThanOrEqual(0)
    expect(close).toBeGreaterThan(open)
    // The heading sits strictly between the open and close tags.
    expect(heading).toBeGreaterThan(open)
    expect(heading).toBeLessThan(close)
    // And the wrapped text is the exact unseen text, trimmed, between the tags.
    expect(between(out, '<recent-messages>\n', '\n</recent-messages>')).toBe('assistant said:\n## Next\nship the parser')
  })

  // M7: an unknown placeholder is a hard error, so a typo in a template swap cannot
  // silently drop a section.
  test('M7 an unknown placeholder throws an Error naming it', () => {
    let caught: unknown = null
    try {
      buildHandoffPrompt('A {{TYPO}} B {{NOW}}', baseInputs)
    } catch (err) {
      caught = err
    }
    expect(caught instanceof Error).toBe(true)
    expect((caught as Error).message).toContain('{{TYPO}}')
  })

  test('M7 prototype-chain names are unknown placeholders too', () => {
    for (const name of ['CONSTRUCTOR', 'TOSTRING', 'HASOWNPROPERTY']) {
      expect(() => buildHandoffPrompt(`x {{${name}}}`, baseInputs)).toThrow()
    }
  })
})

describe('splitHandoffReply', () => {
  const RULES = (
    '## Session rules\n- No force pushes\n- Ask before spending\n' +
    'Keep rules short and link a file for anything long.\n'.repeat(3)
  ).trim()

  test('delimiter alone at column 0 splits the reply; both parts trimmed', () => {
    const r = splitHandoffReply(`PART1-TEXT\n${DELIMITER}\n${RULES}`)
    expect(r.delimiterFound).toBe(true)
    expect(r.part2Usable).toBe(true)
    expect(r.part1).toBe('PART1-TEXT')
    expect(r.part2).toBe(RULES)
  })

  test('CRLF around the delimiter works identically', () => {
    const r = splitHandoffReply(`PART1-TEXT\r\n${DELIMITER}\r\n${RULES}`)
    expect(r.delimiterFound).toBe(true)
    expect(r.part2Usable).toBe(true)
    expect(r.part1).toBe('PART1-TEXT')
    expect(r.part2).toBe(RULES)
  })

  test('no delimiter: part1 is the trimmed reply, no part2', () => {
    const r = splitHandoffReply('  just a normal reply\nwith two lines  ')
    expect(r.delimiterFound).toBe(false)
    expect(r.part2).toBeNull()
    expect(r.part2Usable).toBe(false)
    expect(r.part1).toBe('just a normal reply\nwith two lines')
  })

  test('delimiter mentioned inline (not at column 0) is ignored', () => {
    const r = splitHandoffReply(`see ${DELIMITER} inline in a sentence\nmore text`)
    expect(r.delimiterFound).toBe(false)
    expect(r.part2).toBeNull()
    expect(r.part2Usable).toBe(false)
    expect(r.part1).toBe(`see ${DELIMITER} inline in a sentence\nmore text`)
  })

  test('delimiter inside part 1 and again before part 2: splits on the last column-0 line', () => {
    const r = splitHandoffReply(`ALPHA-TEXT\n${DELIMITER}\nBETA-TEXT\n${DELIMITER}\n${RULES}`)
    expect(r.delimiterFound).toBe(true)
    expect(r.part1).toBe(`ALPHA-TEXT\n${DELIMITER}\nBETA-TEXT`)
    expect(r.part2).toBe(RULES)
  })

  test('delimiter with empty or whitespace-only part 2: found but not usable', () => {
    for (const tail of ['', '   \n  ', '\n']) {
      const r = splitHandoffReply(`PART1-TEXT\n${DELIMITER}${tail}`)
      expect(r.delimiterFound).toBe(true)
      expect(r.part2Usable).toBe(false)
    }
  })
})

describe('isValidHandoff', () => {
  const pad = (n: number): string => 'word '.repeat(Math.ceil(n / 5))

  test('at least 200 chars with an expected markdown heading at any level is valid', () => {
    for (const h of ['# Task State', '## Task State', '### Next']) {
      expect(isValidHandoff(`${h}\n${pad(250)}`)).toBe(true)
    }
  })

  test('bold-only title with no markdown heading is invalid', () => {
    expect(isValidHandoff(`**Task State**\n${pad(250)}`)).toBe(false)
  })

  test('under 200 chars is invalid even with a valid heading', () => {
    expect(isValidHandoff(`## Task State\n${pad(50)}`)).toBe(false)
  })

  test('only unrelated headings is invalid', () => {
    expect(isValidHandoff(`## Random Notes\n${pad(250)}`)).toBe(false)
  })
})

describe('planRotation', () => {
  const DIR = '/tmp/ac-test/auto-compact'

  test('no existing files: nothing to move', () => {
    expect(planRotation(DIR, [])).toEqual([])
  })

  test('only handoff.md: one move to prev1', () => {
    expect(planRotation(DIR, ['handoff.md'])).toEqual([
      { from: `${DIR}/handoff.md`, to: `${DIR}/handoff.prev1.md` },
    ])
  })

  test('full set: safe order, highest-numbered move first so nothing is overwritten', () => {
    const want = [
      { from: `${DIR}/handoff.prev2.md`, to: `${DIR}/handoff.prev3.md` },
      { from: `${DIR}/handoff.prev1.md`, to: `${DIR}/handoff.prev2.md` },
      { from: `${DIR}/handoff.md`, to: `${DIR}/handoff.prev1.md` },
    ]
    expect(planRotation(DIR, ['handoff.md', 'handoff.prev1.md', 'handoff.prev2.md', 'handoff.prev3.md'])).toEqual(want)
  })

  test('gap at prev1: prev2 still moves to prev3 and handoff fills prev1', () => {
    expect(planRotation(DIR, ['handoff.md', 'handoff.prev2.md'])).toEqual([
      { from: `${DIR}/handoff.prev2.md`, to: `${DIR}/handoff.prev3.md` },
      { from: `${DIR}/handoff.md`, to: `${DIR}/handoff.prev1.md` },
    ])
  })
})

describe('buildHandoffMessage', () => {
  const DIR = '/tmp/ac-test/auto-compact'
  const TRANSCRIPT = '/tmp/ac-test/transcripts/session-42.jsonl'
  const NOW = '2026-12-17T12:00:00Z'
  const params = {
    now: NOW,
    trigger: 'plugin' as const,
    tokens: '42000',
    handoffText: 'HANDOFF-BODY-SENTINEL-91\n## Task State\nworking on it',
    sessionRulesText: 'RULES-BODY-SENTINEL-92\n- no force pushes',
    paths: { handoffDir: DIR, transcriptPath: TRANSCRIPT },
  }

  test('shape: a user message with empty toolUses and no handle property', () => {
    const m = buildHandoffMessage(params)
    expect(m.role).toBe('user')
    expect(m.toolUses).toEqual([])
    expect(Object.hasOwn(m, 'handle')).toBe(false)
  })

  test('header carries now, trigger and tokens, plus the user-authority disclaimer', () => {
    const m = buildHandoffMessage(params)
    expect(m.text).toContain(NOW)
    expect(m.text).toContain('42000')
    expect(m.text).toContain('plugin')
    // The message must state it carries none of the user's authority (or equivalent framing).
    expect(m.text).toMatch(/user'?s authority/i)
  })

  test('with a handoff dir: names handoff.md, session-rules.md, prev1-3 and the transcript', () => {
    const m = buildHandoffMessage(params)
    expect(m.text).toContain(`${DIR}/handoff.md`)
    expect(m.text).toContain(`${DIR}/session-rules.md`)
    expect(m.text).toContain(`${DIR}/handoff.prev1.md`)
    expect(m.text).toContain(`${DIR}/handoff.prev2.md`)
    expect(m.text).toContain(`${DIR}/handoff.prev3.md`)
    expect(m.text).toContain(TRANSCRIPT)
  })

  test('null handoff dir: keeps the transcript path, omits the handoff file paths', () => {
    const m = buildHandoffMessage({ ...params, paths: { handoffDir: null, transcriptPath: TRANSCRIPT } })
    expect(m.text).toContain(TRANSCRIPT)
    expect(m.text).not.toContain('handoff.md')
    expect(m.text).not.toContain('session-rules.md')
    expect(m.text).not.toContain('prev1')
    expect(m.text).not.toContain('null')
    expect(m.text).not.toContain('undefined')
  })

  test('includes the handoff text and the session rules text', () => {
    const m = buildHandoffMessage(params)
    expect(m.text).toContain('HANDOFF-BODY-SENTINEL-91')
    expect(m.text).toContain('RULES-BODY-SENTINEL-92')
  })

  // M-6: when a file could not be saved, the message says so instead of claiming the
  // file is on disk; the full text stays inline either way.
  test('M-6 handoffSaved false: no "also on disk" claim for handoff.md; says saving failed and the handoff is inline', () => {
    const m = buildHandoffMessage({ ...params, handoffSaved: false })
    expect(m.text).not.toContain(`## Handoff (also on disk at ${DIR}/handoff.md)`)
    expect(m.text).toContain('## Handoff (not saved to disk — write failed; full text inline below)')
    expect(m.text).toContain(`- ${DIR}/handoff.md — NOT updated (saving this handoff to disk failed; full handoff is inline below)`)
    // The handoff text itself is still inline.
    expect(m.text).toContain('HANDOFF-BODY-SENTINEL-91')
    // The rules file is unaffected: still reported as on disk.
    expect(m.text).toContain(`## Session rules (also on disk at ${DIR}/session-rules.md)`)
  })

  test('M-6 rulesSaved false: says the on-disk session-rules.md was not updated', () => {
    const m = buildHandoffMessage({ ...params, rulesSaved: false })
    expect(m.text).not.toContain(`## Session rules (also on disk at ${DIR}/session-rules.md)`)
    expect(m.text).toContain('## Session rules (on-disk file was not updated)')
    expect(m.text).toContain(`- ${DIR}/session-rules.md — NOT updated (reading or saving session rules failed)`)
    // The handoff is unaffected: still reported as on disk.
    expect(m.text).toContain(`## Handoff (also on disk at ${DIR}/handoff.md)`)
    expect(m.text).toContain('RULES-BODY-SENTINEL-92')
  })

  test('M-6 both flags false: neither file is claimed to be on disk', () => {
    const m = buildHandoffMessage({ ...params, handoffSaved: false, rulesSaved: false })
    expect(m.text).not.toContain('also on disk at')
    expect(m.text).toContain('## Handoff (not saved to disk')
    expect(m.text).toContain('## Session rules (on-disk file was not updated)')
  })

  test('M-6 the flags are optional: absent flags keep the on-disk claims (back compatible)', () => {
    const m = buildHandoffMessage(params)
    expect(m.text).toContain(`## Handoff (also on disk at ${DIR}/handoff.md)`)
    expect(m.text).toContain(`## Session rules (also on disk at ${DIR}/session-rules.md)`)
  })
})

describe('buildFallbackPointerMessage', () => {
  const DIR = '/tmp/ac-test/auto-compact'
  const TRANSCRIPT = '/tmp/ac-test/transcripts/session-42.jsonl'
  const MTIME = '2026-12-17T11:00:00Z'
  const params = {
    reason: 'compaction failed 3 times in a row',
    handoffDir: DIR,
    lastHandoffMtimeIso: MTIME,
    transcriptPath: TRANSCRIPT,
  }

  test('shape: a user message with empty toolUses and no handle property', () => {
    const m = buildFallbackPointerMessage(params)
    expect(m.role).toBe('user')
    expect(m.toolUses).toEqual([])
    expect(Object.hasOwn(m, 'handle')).toBe(false)
  })

  test('names the reason, the last handoff with its timestamp, the rules file and the transcript', () => {
    const m = buildFallbackPointerMessage(params)
    expect(m.text).toContain('compaction failed 3 times in a row')
    expect(m.text).toContain(`${DIR}/handoff.md`)
    expect(m.text).toContain(MTIME)
    expect(m.text).toContain(`${DIR}/session-rules.md`)
    expect(m.text).toContain(TRANSCRIPT)
  })

  test('null handoff dir: keeps reason and transcript, omits file paths and any null/undefined', () => {
    const m = buildFallbackPointerMessage({ ...params, handoffDir: null })
    expect(m.text).toContain('compaction failed 3 times in a row')
    expect(m.text).toContain(TRANSCRIPT)
    expect(m.text).not.toContain('handoff.md')
    expect(m.text).not.toContain('session-rules.md')
    expect(m.text).not.toContain('null')
    expect(m.text).not.toContain('undefined')
  })

  test('null mtime: keeps the paths, carries no timestamp', () => {
    const m = buildFallbackPointerMessage({ ...params, lastHandoffMtimeIso: null })
    expect(m.text).toContain(`${DIR}/handoff.md`)
    expect(m.text).toContain(TRANSCRIPT)
    expect(m.text).not.toMatch(/\d{4}-\d{2}-\d{2}T/)
    expect(m.text).not.toContain('null')
    expect(m.text).not.toContain('undefined')
  })
})

describe('parseSafetyVerdict', () => {
  const notNowReason = (raw: string): string => {
    const v = parseSafetyVerdict(raw)
    expect(v.kind).toBe('not-now')
    return v.kind === 'not-now' ? v.reason : '<not a not-now verdict>'
  }

  test('a bare SAFE in several wrapped forms is safe', () => {
    for (const s of ['SAFE', 'SAFE.', 'SAFE!', '**SAFE**', '`SAFE`', '_SAFE_!']) {
      expect(parseSafetyVerdict(s)).toEqual({ kind: 'safe' })
    }
  })

  test('SAFE on the last non-empty line after a preamble is safe', () => {
    expect(parseSafetyVerdict('Let me check the state.\nSAFE')).toEqual({ kind: 'safe' })
  })

  test('NOT-NOW with a colon yields the reason after it', () => {
    expect(parseSafetyVerdict('NOT-NOW: mid-edit with unsaved reasoning')).toEqual({
      kind: 'not-now',
      reason: 'mid-edit with unsaved reasoning',
    })
  })

  test('NOT-NOW wrapped in bold still parses with its reason', () => {
    expect(notNowReason('**NOT-NOW**: mid-edit.')).toContain('mid-edit')
  })

  test('NOT-NOW with no colon gets the reason "unspecified"', () => {
    expect(parseSafetyVerdict('NOT-NOW')).toEqual({ kind: 'not-now', reason: 'unspecified' })
  })

  test('NOT-NOW on the last line after a preamble yields its reason', () => {
    expect(notNowReason('Thinking...\nNOT-NOW: fresh tool output unreported')).toBe('fresh tool output unreported')
  })

  test('an unrecognised reply is unparseable and carries the raw text', () => {
    const v = parseSafetyVerdict('Maybe later, I am not sure')
    expect(v.kind).toBe('unparseable')
    if (v.kind === 'unparseable') {
      expect(v.raw).toContain('Maybe later')
      expect(v.raw.length).toBeLessThanOrEqual(200)
    }
  })

  test('a long unparseable reply caps raw at 200 chars', () => {
    const v = parseSafetyVerdict('u'.repeat(300))
    expect(v.kind).toBe('unparseable')
    if (v.kind === 'unparseable') {
      expect(v.raw.length).toBeLessThanOrEqual(200)
    }
  })

  test('a long NOT-NOW reason caps at 200 chars', () => {
    const v = parseSafetyVerdict(`NOT-NOW: ${'r'.repeat(300)}`)
    expect(v.kind).toBe('not-now')
    if (v.kind === 'not-now') {
      expect(v.reason.length).toBeLessThanOrEqual(200)
    }
  })
})