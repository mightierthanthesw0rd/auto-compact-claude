// Tests for the pure parts of the OpenCode adapter: context measurement, transcript
// rendering and trimming, reply parsing, file paths and the options.

import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { persistHandoff, readRules, sanitiseSessionId, sessionDir, stateRoot, writeAtomic } from '../opencode/files'
import { CHARS_PER_TOKEN, measureContext, messagesOf } from '../opencode/measure'
import { MAX_TIMEOUT_MS, OC_DEFAULT_HARD, OC_DEFAULT_SOFT, resolveOptions } from '../opencode/options'
import { buildSummary, parseHandoffReply, stripBeforeFirstHeading } from '../opencode/reply'
import {
  fitTranscript,
  joinTranscript,
  renderHookMessages,
  renderSessionMessages,
  tailTranscript,
  transcriptChars,
} from '../opencode/transcript'
import type { SessionMsg } from '../opencode/types'
import { GOOD_REPLY, assistantMsg, compactionMsg, toolPart, usage, userMsg } from './opencode-fake'

describe('measureContext', () => {
  test('uses the last assistant message with usage numbers', () => {
    const m = measureContext([userMsg('hi'), assistantMsg(usage(1000, 50)), assistantMsg(usage(2000, 60))])
    expect(m?.measured).toBe(2060)
    expect(m?.tokens).toBe(2060)
    expect(m?.index).toBe(2)
  })

  test('adds chars/3 for tool results INSIDE the last assistant message', () => {
    const big = 'x'.repeat(30_000)
    const m = measureContext([assistantMsg(usage(10_000, 100), [{ type: 'text', text: 'reading' }, toolPart('c1', 'read', big)])])
    expect(CHARS_PER_TOKEN).toBe(3)
    expect(m?.trailingChars).toBe(30_000)
    expect(m?.trailing).toBe(10_000)
    expect(m?.tokens).toBe(10_100 + 10_000)
  })

  test('adds chars/3 for messages after the measured one, and counts only tool RESULTS in the measured message', () => {
    const m = measureContext([
      assistantMsg(usage(5_000, 0), [{ type: 'text', text: 'a'.repeat(9_000) }, toolPart('c1', 'read', 'y'.repeat(300), { path: 'p'.repeat(600) })]),
      userMsg('u'.repeat(3_000)),
    ])
    // 300 result chars in the measured message + 3,000 of the user message; the assistant text and the input are in the usage numbers
    expect(m?.trailingChars).toBe(3_300)
    expect(m?.trailing).toBe(1_100)
    expect(m?.after).toBe(1)
  })

  test('the body of a failed tool call counts too (state.error), in the measured message and after it', () => {
    const failed = (id: string, chars: number) => ({
      type: 'tool',
      id,
      name: 'bash',
      state: { status: 'error', error: [{ type: 'text', text: 'e'.repeat(chars) }] },
    })
    const m = measureContext([assistantMsg(usage(5_000, 0), [failed('c1', 3_000)]), assistantMsg(undefined, [failed('c2', 600)])])
    expect(m?.trailingChars).toBe(3_600)
    expect(m?.trailing).toBe(1_200)
    // a string error and an error object are counted too
    const odd = measureContext([assistantMsg(usage(1_000, 0), [{ type: 'tool', id: 'c', name: 'x', state: { status: 'error', error: 'boom'.repeat(30) } }])])
    expect(odd?.trailingChars).toBe(120)
  })

  test('right after a compaction there is no measurement (unknown, not zero)', () => {
    expect(measureContext([compactionMsg()])).toBeNull()
    // pre-compaction usage must not count even if the list still holds it
    expect(measureContext([assistantMsg(usage(250_000)), compactionMsg()])).toBeNull()
    // a running compaction does not reset the measurement
    expect(measureContext([assistantMsg(usage(1_000)), { type: 'compaction', status: 'running' }])?.measured).toBe(1_100)
  })

  test('a new assistant message after the compaction is measured again', () => {
    expect(measureContext([compactionMsg(), assistantMsg(usage(7_000, 0))])?.tokens).toBe(7_000)
  })

  test('assistant messages without usage numbers (still running) are skipped', () => {
    const m = measureContext([assistantMsg(usage(4_000, 0)), assistantMsg(undefined, [toolPart('c2', 'bash', 'z'.repeat(600))])])
    expect(m?.index).toBe(0)
    expect(m?.trailingChars).toBe(602) // the 600-char result plus the 2-char input ({}) of the half-finished tool call
  })

  test('thinking tokens are left out by default and counted on request', () => {
    const msgs = [assistantMsg(usage(10_000, 500, 8_000, 2_000, 1_000))]
    const dflt = measureContext(msgs)
    expect(dflt?.measured).toBe(10_000 + 500 + 2_000 + 1_000)
    expect(dflt?.reasoning).toBe(8_000)
    expect(measureContext(msgs, { includeReasoning: true })?.measured).toBe(dflt!.measured + 8_000)
  })

  test('messagesOf accepts a list or { data }', () => {
    const list: SessionMsg[] = [userMsg('a')]
    expect(messagesOf(list)).toBe(list)
    expect(messagesOf({ data: list })).toBe(list)
    expect(messagesOf(undefined)).toEqual([])
  })
})

describe('transcript rendering', () => {
  test('renders hook messages in the Claude Code line forms and drops thinking', () => {
    const text = joinTranscript(
      renderHookMessages([
        { role: 'user', content: [{ type: 'text', text: 'fix it' }] },
        {
          role: 'assistant',
          content: [
            { type: 'reasoning', text: 'secret thoughts' },
            { type: 'text', text: 'looking' },
            { type: 'tool-call', id: 'c1', name: 'read', input: { path: 'a.ts' } },
          ],
        },
        { role: 'tool', content: [{ type: 'tool-result', id: 'c1', name: 'read', result: { type: 'text', value: 'BODY' } }] },
        { role: 'tool', content: [{ type: 'tool-result', id: 'c2', name: 'bash', result: { type: 'error', value: 'boom' } }] },
        { role: 'tool', content: [{ type: 'tool-result', id: 'c3', name: 'bash', result: { type: 'json', value: { a: 1 } } }] },
      ]),
    )
    expect(text).toContain('user: fix it')
    expect(text).toContain('assistant: looking\ntool_use read (c1): {"path":"a.ts"}')
    expect(text).toContain('tool_result (c1): BODY')
    expect(text).toContain('tool_result (c2) [error]: boom')
    expect(text).toContain('tool_result (c3): {"a":1}')
    expect(text).not.toContain('secret thoughts')
  })

  test('renders session messages (tool calls and results included)', () => {
    const text = joinTranscript(
      renderSessionMessages([
        userMsg('go'),
        assistantMsg(usage(1), [{ type: 'text', text: 'ok' }, toolPart('c9', 'grep', 'RESULT', { q: 'x' }), { type: 'reasoning', text: 'hidden' }]),
        { type: 'idle' },
      ]),
    )
    expect(text).toBe('user: go\n\nassistant: ok\ntool_use grep (c9): {"q":"x"}\ntool_result (c9): RESULT')
  })
})

describe('fitTranscript', () => {
  const bigResults = (n: number, size: number) =>
    renderHookMessages(
      Array.from({ length: n }, (_, i) => ({
        role: 'tool',
        content: [{ type: 'tool-result', id: `c${i}`, name: 'read', result: { type: 'text', value: `H${i}-${'m'.repeat(size)}-T${i}` } }],
      })),
    )

  test('a transcript that fits is returned unchanged', () => {
    const msgs = bigResults(2, 1_000)
    const fit = fitTranscript(msgs, 100_000)
    expect(fit.trimmedBlocks).toBe(0)
    expect(joinTranscript(fit.messages)).toBe(joinTranscript(msgs))
  })

  test('over the budget: the largest tool results are trimmed first, head and tail kept, small ones stay whole', () => {
    const small = renderHookMessages([{ role: 'tool', content: [{ type: 'tool-result', id: 'small', name: 'x', result: { type: 'text', value: 'SMALL-RESULT' } }] }])
    const msgs = [...small, ...bigResults(5, 300_000)] // ~1.5M chars
    const budget = 705_000 // 235k tokens at 3 chars per token
    expect(transcriptChars(msgs)).toBeGreaterThan(budget)
    const fit = fitTranscript(msgs, budget)
    expect(fit.chars).toBeLessThanOrEqual(budget)
    expect(fit.droppedMessages).toBe(0)
    const out = joinTranscript(fit.messages)
    expect(out).toContain('tool_result (small): SMALL-RESULT')
    for (let i = 0; i < 5; i++) {
      expect(out).toContain(`H${i}-`) // head kept
      expect(out).toContain(`-T${i}`) // tail kept
    }
    expect(out).toContain('characters of this tool result trimmed to fit')
    expect(fit.trimmedBlocks).toBe(5)
    // the input was not modified
    expect(joinTranscript(msgs).length).toBeGreaterThan(1_400_000)
  })

  test('when even trimmed results do not fit, the oldest messages are dropped', () => {
    const msgs = renderHookMessages(
      Array.from({ length: 400 }, (_, i) => ({ role: 'user', content: [{ type: 'text', text: `message-${i}-${'u'.repeat(2_000)}` }] })),
    )
    const fit = fitTranscript(msgs, 100_000)
    expect(fit.chars).toBeLessThanOrEqual(100_000)
    expect(fit.droppedMessages).toBeGreaterThan(300)
    const out = joinTranscript(fit.messages)
    expect(out).toContain('message-399-')
    expect(out).not.toContain('message-0-')
    expect(out).toContain('earlier messages left out')
  })

  test('inputs of tool calls are the second tier: trimmed before any message is dropped', () => {
    const msgs = renderHookMessages([
      { role: 'user', content: [{ type: 'text', text: 'write the file' }] },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'w1', name: 'write', input: { path: 'big.ts', body: `HEAD${'b'.repeat(400_000)}TAIL` } }] },
      { role: 'tool', content: [{ type: 'tool-result', id: 'w1', name: 'write', result: { type: 'text', value: 'ok' } }] },
      { role: 'user', content: [{ type: 'text', text: 'thanks' }] },
    ])
    const fit = fitTranscript(msgs, 50_000)
    expect(fit.chars).toBeLessThanOrEqual(50_000)
    expect(fit.droppedMessages).toBe(0)
    const out = joinTranscript(fit.messages)
    expect(out).toContain('write the file')
    expect(out).toContain('tool_use write (w1): ')
    expect(out).toContain('characters of this tool input trimmed to fit')
    expect(out).toContain('thanks')
  })

  test('the result never exceeds the budget, even with one huge message that cannot be dropped', () => {
    const msgs = renderHookMessages([{ role: 'user', content: [{ type: 'text', text: `START${'u'.repeat(500_000)}END` }] }])
    const fit = fitTranscript(msgs, 20_000)
    expect(fit.chars).toBeLessThanOrEqual(20_000)
    expect(joinTranscript(fit.messages).length).toBeLessThanOrEqual(20_000)
    const out = joinTranscript(fit.messages)
    expect(out).toContain('START')
    expect(out).toContain('END')
    // dropping leaves a marker; the clamp still holds with it
    const many = renderHookMessages([
      ...Array.from({ length: 50 }, (_, i) => ({ role: 'user', content: [{ type: 'text', text: `m${i}-${'x'.repeat(1_000)}` }] })),
      { role: 'user', content: [{ type: 'text', text: `LAST${'y'.repeat(200_000)}` }] },
    ])
    const fit2 = fitTranscript(many, 30_000)
    expect(fit2.chars).toBeLessThanOrEqual(30_000)
    expect(fit2.droppedMessages).toBeGreaterThan(0)
  })

  test('tailTranscript keeps the newest messages within the budget and clips tool results', () => {
    const msgs = renderSessionMessages([
      userMsg(`OLD-MESSAGE${'o'.repeat(5_000)}`),
      assistantMsg(usage(1), [toolPart('c1', 'read', `HEAD${'z'.repeat(20_000)}TAIL`)]),
      userMsg('NEWEST'),
    ])
    const tail = tailTranscript(msgs, 6_000, 1_500)
    expect(tail).toContain('NEWEST')
    expect(tail).toContain('HEAD')
    expect(tail).toContain('TAIL')
    expect(tail).not.toContain('OLD-MESSAGE')
    expect(tail.length).toBeLessThanOrEqual(6_000)
  })
})

describe('reply parsing', () => {
  test('text before the first heading of Part 1 is stripped (the M2 cases)', () => {
    const body = '# Handoff — session\n\n## Task State\n' + 'work '.repeat(60) + '\n\n## Next\n- go'
    for (const pre of ['handoff.md\n\n', 'Part 1: handoff.md\n\n', 'Part 1 below. Note the git facts conflict, so `[unverified]`.\n\n']) {
      const parsed = parseHandoffReply(`${pre}${body}\n\n=====SESSION-RULES.md=====\n## Session rules\n- r`)
      expect(parsed.part1.startsWith('# Handoff — session')).toBe(true)
      expect(parsed.valid).toBe(true)
      expect(parsed.strippedChars).toBeGreaterThan(0)
      expect(parsed.part2).toBe('## Session rules\n- r')
      expect(parsed.part2Usable).toBe(true)
    }
  })

  test('a reply that starts with the heading is untouched; one with no heading stays invalid', () => {
    expect(stripBeforeFirstHeading('# A\nbody')).toBe('# A\nbody')
    expect(stripBeforeFirstHeading('no heading here')).toBe('no heading here')
    expect(parseHandoffReply('just words '.repeat(50)).valid).toBe(false)
    expect(parseHandoffReply('').valid).toBe(false)
  })

  test('a heading that only appears in Part 2 does not make Part 1 valid', () => {
    const parsed = parseHandoffReply('some words '.repeat(40) + '\n=====SESSION-RULES.md=====\n## Task State\nx')
    expect(parsed.valid).toBe(false)
  })

  test('the summary carries the handoff; the rules go where they really are (instructions, inline, or nowhere)', () => {
    const a = buildSummary({ now: 'N', trigger: 'plugin', tokens: '1,000', handoff: '# H\nbody', rules: { kind: 'instructions' } })
    expect(a).toContain('## Handoff\n# H\nbody')
    expect(a).toContain('auto-compact-session-rules')
    expect(a).not.toContain('## Session rules')
    expect(a).toContain('not from the user')
    const b = buildSummary({ now: 'N', trigger: 'manual', tokens: '1', handoff: '# H', rules: { kind: 'inline', text: '- rule' } })
    expect(b).toContain('## Session rules\n- rule')
    expect(b).not.toContain('auto-compact-session-rules')
    const c = buildSummary({ now: 'N', trigger: 'auto', tokens: '1', handoff: '# H', rules: { kind: 'none' } })
    expect(c).not.toContain('auto-compact-session-rules')
    expect(c).not.toContain('## Session rules')
    expect(c).toContain('trigger: auto')
  })
})

describe('state files', () => {
  test('XDG_STATE_HOME is read when the path is built; the default is ~/.local/state', () => {
    expect(stateRoot({ XDG_STATE_HOME: '/scratch/state' }, '/home/u')).toBe('/scratch/state/auto-compact/opencode')
    expect(stateRoot({}, '/home/u')).toBe('/home/u/.local/state/auto-compact/opencode')
    expect(stateRoot({ XDG_STATE_HOME: '' }, '/home/u')).toBe('/home/u/.local/state/auto-compact/opencode')
    expect(stateRoot({ XDG_STATE_HOME: 'relative/dir' }, '/home/u')).toBe('/home/u/.local/state/auto-compact/opencode')
    expect(sessionDir({ XDG_STATE_HOME: '/s' }, 'ses_ab', '/h')).toBe('/s/auto-compact/opencode/ses_ab')
  })

  test('session ids become safe folder names', () => {
    expect(sanitiseSessionId('ses_01HZX')).toBe('ses_01HZX')
    expect(sanitiseSessionId('../../etc/passwd')).toBe('.._.._etc_passwd')
    expect(sanitiseSessionId('a/b\\c d')).toBe('a_b_c_d')
    expect(sanitiseSessionId('..')).toBe('__')
    expect(sanitiseSessionId('')).toBe('unknown')
    expect(sanitiseSessionId('x'.repeat(300)).length).toBe(128)
    expect(sanitiseSessionId('../x')).not.toContain('/')
  })

  test('persistHandoff rotates the snapshots and writes the files', () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'ac-files-')), 'ses')
    for (let i = 1; i <= 5; i++) {
      const res = persistHandoff(dir, `handoff ${i}`, `rules ${i}`)
      expect(res).toEqual({ rotation: 'ok', handoff: 'ok', rules: 'written' })
    }
    expect(readFileSync(join(dir, 'handoff.md'), 'utf8')).toBe('handoff 5')
    expect(readFileSync(join(dir, 'handoff.prev1.md'), 'utf8')).toBe('handoff 4')
    expect(readFileSync(join(dir, 'handoff.prev2.md'), 'utf8')).toBe('handoff 3')
    expect(readFileSync(join(dir, 'handoff.prev3.md'), 'utf8')).toBe('handoff 2')
    expect(readdirSync(dir).sort()).toEqual(['handoff.md', 'handoff.prev1.md', 'handoff.prev2.md', 'handoff.prev3.md', 'session-rules.md'])
    expect(readRules(dir)).toEqual({ text: 'rules 5', readable: true })
  })

  test('with no Part 2 the rules file is left alone; a missing file reads as empty', () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'ac-files-')), 'ses')
    expect(readRules(dir)).toEqual({ text: '', readable: true })
    persistHandoff(dir, 'h1', 'r1')
    const res = persistHandoff(dir, 'h2', null)
    expect(res.rules).toBe('kept')
    expect(readFileSync(join(dir, 'session-rules.md'), 'utf8')).toBe('r1')
    expect(existsSync(join(dir, 'handoff.prev1.md'))).toBe(true)
  })

  test('writeAtomic replaces the file in one rename and leaves the old text when the write fails', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ac-files-'))
    const target = join(dir, 'handoff.md')
    writeAtomic(target, 'first')
    writeAtomic(target, 'second')
    expect(readFileSync(target, 'utf8')).toBe('second')
    expect(readdirSync(dir)).toEqual(['handoff.md']) // no temporary file left behind
    mkdirSync(`${target}.tmp`) // the temporary name is taken by a folder: the write fails
    expect(() => writeAtomic(target, 'third')).toThrow()
    expect(readFileSync(target, 'utf8')).toBe('second')
  })

  test('a write that cannot happen is reported, not thrown', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'ac-files-')), 'plain')
    writeFileSync(file, 'x')
    const res = persistHandoff(join(file, 'under-a-file'), 'h', 'r')
    expect(res.handoff).toBe('error')
    expect(res.error).toContain('mkdir')
  })
})

describe('options', () => {
  test('defaults: soft 150,000 and hard 200,000, no countdown', () => {
    const { trigger, oc } = resolveOptions(undefined)
    expect(trigger.softThreshold).toBe(OC_DEFAULT_SOFT)
    expect(trigger.hardThreshold).toBe(OC_DEFAULT_HARD)
    expect(trigger.countdownSeconds).toBe(0)
    expect(trigger.retryTurns).toBe(3)
    expect(trigger.retryMinutes).toBe(5)
    expect(trigger.loopGuardTokens).toBe(50_000)
    expect(oc.includeReasoning).toBe(false)
    expect(oc.promptTokenBudget).toBe(235_000)
    expect(oc.handoffTimeoutMs).toBe(480_000)
  })

  test('values from the config entry win; bad values fall back; countdown stays off', () => {
    const { trigger, oc } = resolveOptions({ softThreshold: 15_000, hardThreshold: 'x', countdownSeconds: 30, loopGuardTokens: 5_000, handoffTimeoutMs: -1, includeReasoning: true })
    expect(trigger.softThreshold).toBe(15_000)
    expect(trigger.hardThreshold).toBe(OC_DEFAULT_HARD)
    expect(trigger.countdownSeconds).toBe(0)
    expect(trigger.loopGuardTokens).toBe(5_000)
    expect(oc.handoffTimeoutMs).toBe(480_000)
    expect(oc.includeReasoning).toBe(true)
  })

  test('a timeout too large for setTimeout is clamped to one hour (it would fire at once otherwise)', () => {
    const { oc } = resolveOptions({ handoffTimeoutMs: 2 ** 40, safetyTimeoutMs: 3_000_000_000 })
    expect(oc.handoffTimeoutMs).toBe(MAX_TIMEOUT_MS)
    expect(oc.safetyTimeoutMs).toBe(MAX_TIMEOUT_MS)
    expect(resolveOptions({ handoffTimeoutMs: 90_000 }).oc.handoffTimeoutMs).toBe(90_000)
  })

  test('the resume command named in the self-pause notice is the OpenCode command', () => {
    expect(resolveOptions(undefined).trigger.resumeCommand).toBe('/auto-compact-pause')
  })
})

test('the good reply used by the adapter tests is valid', () => {
  expect(parseHandoffReply(GOOD_REPLY).valid).toBe(true)
})
