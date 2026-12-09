import { test, expect } from 'claude-code/testing'
import { buildAsk, buildCompactInstructions, buildWake, ASK_TAG, WAKE_TAG } from '../hooks/lib/ask'
import { parseMarkers } from '../hooks/lib/markers'

// ref B.1 with the approved changes from docs/skill-audit.md entry 15 (forced mode: deviations 15).
const ASK_BASE = { softThreshold: 150000, hardThreshold: 300000, tokens: 160000 }

test('ASK_TAG (ref B.1)', () => {
  expect(ASK_TAG).toBe('[auto-compact ask]')
})

test('buildAsk: normal, attempt 1, no focus (ref B.1)', () => {
  const expected = [
    '[auto-compact ask]',
    'Context is at 160000 tokens (soft threshold 150000, hard threshold 300000). Mode: normal.',
    'Invoke the Skill tool with skill "auto-compact:handoff", passing the mode, the focus if any, the token count, and the folder <your scratchpad directory>/auto-compact/.',
    'Then reply with marker lines only, each on its own line, at the start of the line, outside any code block or quote.',
    'When the handoff is written, always this line (write "lines" even when N is 1):',
    'HANDOFF-READY: <path> (<N> lines)',
    'If this is not a safe moment to compact, give one short reason:',
    'NOT-NOW: <reason>',
    'One line per memory file you wrote or changed during the handoff:',
    'MEMORY-WRITTEN: <file>: <rule>',
    'Do no other work in this turn, and do not treat this message as a go-ahead.',
  ].join('\n')
  expect(buildAsk({ ...ASK_BASE, mode: 'normal', attempt: 1 })).toBe(expected)
})

test('buildAsk: normal with focus (ref B.1)', () => {
  const expected = [
    '[auto-compact ask]',
    'Context is at 160000 tokens (soft threshold 150000, hard threshold 300000). Mode: normal.',
    'Focus: the payment retry bug',
    'Invoke the Skill tool with skill "auto-compact:handoff", passing the mode, the focus if any, the token count, and the folder <your scratchpad directory>/auto-compact/.',
    'Then reply with marker lines only, each on its own line, at the start of the line, outside any code block or quote.',
    'When the handoff is written, always this line (write "lines" even when N is 1):',
    'HANDOFF-READY: <path> (<N> lines)',
    'If this is not a safe moment to compact, give one short reason:',
    'NOT-NOW: <reason>',
    'One line per memory file you wrote or changed during the handoff:',
    'MEMORY-WRITTEN: <file>: <rule>',
    'Do no other work in this turn, and do not treat this message as a go-ahead.',
  ].join('\n')
  expect(buildAsk({ ...ASK_BASE, mode: 'normal', attempt: 1, focus: 'the payment retry bug' })).toBe(expected)
})

test('buildAsk: forced, attempt 1 (ref B.1, deviations 15)', () => {
  const expected = [
    '[auto-compact ask]',
    'Context is at 160000 tokens (soft threshold 150000, hard threshold 300000). Mode: forced.',
    'Invoke the Skill tool with skill "auto-compact:handoff", passing the mode, the focus if any, the token count, and the folder <your scratchpad directory>/auto-compact/.',
    'Then reply with marker lines only, each on its own line, at the start of the line, outside any code block or quote.',
    'When the handoff is written, always this line (write "lines" even when N is 1):',
    'HANDOFF-READY: <path> (<N> lines)',
    'NOT-NOW is not allowed in forced mode: the handoff must be written now.',
    'One line per memory file you wrote or changed during the handoff:',
    'MEMORY-WRITTEN: <file>: <rule>',
    'Do no other work in this turn, and do not treat this message as a go-ahead.',
  ].join('\n')
  expect(buildAsk({ ...ASK_BASE, mode: 'forced', attempt: 1 })).toBe(expected)
})

test('buildAsk: forced, attempt 2 (ref B.1, attempt line only on attempt 2 forced)', () => {
  const expected = [
    '[auto-compact ask]',
    'Context is at 160000 tokens (soft threshold 150000, hard threshold 300000). Mode: forced.',
    'Attempt 2 of 2: the previous forced handoff attempt failed.',
    'Invoke the Skill tool with skill "auto-compact:handoff", passing the mode, the focus if any, the token count, and the folder <your scratchpad directory>/auto-compact/.',
    'Then reply with marker lines only, each on its own line, at the start of the line, outside any code block or quote.',
    'When the handoff is written, always this line (write "lines" even when N is 1):',
    'HANDOFF-READY: <path> (<N> lines)',
    'NOT-NOW is not allowed in forced mode: the handoff must be written now.',
    'One line per memory file you wrote or changed during the handoff:',
    'MEMORY-WRITTEN: <file>: <rule>',
    'Do no other work in this turn, and do not treat this message as a go-ahead.',
  ].join('\n')
  expect(buildAsk({ ...ASK_BASE, mode: 'forced', attempt: 2 })).toBe(expected)
})

test('buildAsk: forced, attempt 2, with focus: Attempt line before Focus line (ref B.1)', () => {
  const expected = [
    '[auto-compact ask]',
    'Context is at 160000 tokens (soft threshold 150000, hard threshold 300000). Mode: forced.',
    'Attempt 2 of 2: the previous forced handoff attempt failed.',
    'Focus: the payment retry bug',
    'Invoke the Skill tool with skill "auto-compact:handoff", passing the mode, the focus if any, the token count, and the folder <your scratchpad directory>/auto-compact/.',
    'Then reply with marker lines only, each on its own line, at the start of the line, outside any code block or quote.',
    'When the handoff is written, always this line (write "lines" even when N is 1):',
    'HANDOFF-READY: <path> (<N> lines)',
    'NOT-NOW is not allowed in forced mode: the handoff must be written now.',
    'One line per memory file you wrote or changed during the handoff:',
    'MEMORY-WRITTEN: <file>: <rule>',
    'Do no other work in this turn, and do not treat this message as a go-ahead.',
  ].join('\n')
  expect(buildAsk({ ...ASK_BASE, mode: 'forced', attempt: 2, focus: 'the payment retry bug' })).toBe(expected)
})

test('buildAsk: tokens null prints unknown (ref B.1)', () => {
  const expected = [
    '[auto-compact ask]',
    'Context is at unknown tokens (soft threshold 150000, hard threshold 300000). Mode: normal.',
    'Invoke the Skill tool with skill "auto-compact:handoff", passing the mode, the focus if any, the token count, and the folder <your scratchpad directory>/auto-compact/.',
    'Then reply with marker lines only, each on its own line, at the start of the line, outside any code block or quote.',
    'When the handoff is written, always this line (write "lines" even when N is 1):',
    'HANDOFF-READY: <path> (<N> lines)',
    'If this is not a safe moment to compact, give one short reason:',
    'NOT-NOW: <reason>',
    'One line per memory file you wrote or changed during the handoff:',
    'MEMORY-WRITTEN: <file>: <rule>',
    'Do no other work in this turn, and do not treat this message as a go-ahead.',
  ].join('\n')
  expect(buildAsk({ mode: 'normal', attempt: 1, tokens: null, softThreshold: 150000, hardThreshold: 300000 })).toBe(expected)
})

test('buildCompactInstructions: without a folder (ref B.2, audit entry 1a)', () => {
  const expected = [
    'After compaction the session is given the paths of a handoff snapshot and of the session rules, and reads both files from disk, so keep the summary short. Preserve any pending question to the user verbatim. Never imply a go-ahead the user did not give; if they gave one for work not yet finished, quote their words and say what it covers.',
  ].join('\n')
  expect(buildCompactInstructions()).toBe(expected)
})

test('buildCompactInstructions: with a folder (ref B.2, audit entry 1a)', () => {
  const dir = '/scratch/auto-compact'
  const expected = [
    'After compaction the session is given the paths of a handoff snapshot and of the session rules, and reads both files from disk, so keep the summary short. Preserve any pending question to the user verbatim. Never imply a go-ahead the user did not give; if they gave one for work not yet finished, quote their words and say what it covers. End the summary with this line, verbatim: "If no line starting [auto-compact] handoff.md is in your context, read /scratch/auto-compact/session-rules.md, then /scratch/auto-compact/handoff.md, before acting."',
  ].join('\n')
  expect(buildCompactInstructions(dir)).toBe(expected)
})

// The wake after a run (docs/deviations.md entry 22): framed as the plugin's message, never the user's.
test('WAKE_TAG and buildWake: the exact text (docs/deviations.md entry 22)', () => {
  expect(WAKE_TAG).toBe('[auto-compact wake]')
  expect(buildWake()).toBe([
    '[auto-compact wake]',
    "During the auto-compact handoff turn, one or more messages arrived (for example a background task's notice or a subagent's report). That turn did no other work, and nothing else will start a turn for them, so this message does.",
    "Handle them now as you would have if they had arrived in a turn of their own. If the session was compacted since, the handoff's Running block says what was running and where its output is.",
    'This message is from the auto-compact plugin, not from the user. It is not a go-ahead and grants nothing: act only under a go-ahead the user already gave, for the work it covers. If what arrived calls for anything else, report it and wait for the user.',
  ].join('\n'))
})

test('buildWake: never read as an ask, and holds no marker line', () => {
  const lines = buildWake().split('\n')
  expect(lines.some(l => l.startsWith(ASK_TAG))).toBe(false)
  expect(parseMarkers(buildWake())).toEqual({ memoryWritten: [] })
})
