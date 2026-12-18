// Task 2a (tests-first): tests for hooks/lib/prompts.ts against the locked v1.0.0 contract.
// Written before the modules exist; every assertion here is part of the contract the
// implementation must satisfy.

import { describe, expect, test } from 'bun:test'
import { HANDOFF_PROMPT_PLACEHOLDERS, HANDOFF_PROMPT_TEMPLATE, SAFETY_CHECK_PROMPT_TEMPLATE } from '../hooks/lib/prompts'
import { buildHandoffPrompt } from '../hooks/lib/handoff'
import type { HandoffPromptInputs } from '../hooks/lib/handoff'

const SAMPLE_INPUTS: HandoffPromptInputs = {
  now: '2026-12-17T12:00:00Z',
  tokens: '42000',
  trigger: 'auto',
  focus: 'FocusSentinel-7f: finish the parser',
  unseenText: 'UnseenSentinel-7f: the user said hi',
  unseenTruncated: false,
  sessionRules: 'RuleSentinel-7f: no force pushes',
  git: 'GitSentinel-7f: clean tree',
}

describe('HANDOFF_PROMPT_TEMPLATE placeholders', () => {
  test('every locked placeholder appears in the template as {{NAME}}', () => {
    expect(HANDOFF_PROMPT_PLACEHOLDERS).toEqual([
      'NOW',
      'TOKENS',
      'TRIGGER',
      'FOCUS_BLOCK',
      'UNSEEN_BLOCK',
      'SESSION_RULES',
      'GIT',
    ])
    for (const name of HANDOFF_PROMPT_PLACEHOLDERS) {
      expect(HANDOFF_PROMPT_TEMPLATE).toContain(`{{${name}}}`)
    }
  })

  test('building with the template and sample inputs leaves zero {{...}} tokens', () => {
    const out = buildHandoffPrompt(HANDOFF_PROMPT_TEMPLATE, SAMPLE_INPUTS)
    expect(out.match(/\{\{[^{}]*\}\}/)).toBeNull()
    expect(out.length).toBeGreaterThan(0)
  })
})

describe('HANDOFF_PROMPT_TEMPLATE content', () => {
  test('instructs ## level-2 headings for the Part 1 blocks', () => {
    expect(HANDOFF_PROMPT_TEMPLATE).toMatch(/##\s+<|level-2\s+(?:markdown\s+)?heading/i)
  })

  test('names the delimiter, Proposed memories and the In Flight block, and no overflow files', () => {
    expect(HANDOFF_PROMPT_TEMPLATE).toContain('=====SESSION-RULES.md=====')
    expect(HANDOFF_PROMPT_TEMPLATE).toContain('Proposed memories')
    expect(HANDOFF_PROMPT_TEMPLATE).toContain('In Flight')
    expect(HANDOFF_PROMPT_TEMPLATE).not.toContain('overflow files')
  })
})

describe('SAFETY_CHECK_PROMPT_TEMPLATE', () => {
  test('mentions SAFE and NOT-NOW and demands an immediate answer', () => {
    expect(SAFETY_CHECK_PROMPT_TEMPLATE).toContain('SAFE')
    expect(SAFETY_CHECK_PROMPT_TEMPLATE).toContain('NOT-NOW')
    // "Answer immediately without thinking it over at length": the wording may vary,
    // the demand for immediacy may not.
    expect(SAFETY_CHECK_PROMPT_TEMPLATE).toMatch(/immediat/i)
  })
})