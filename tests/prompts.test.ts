// Task 2a (tests-first): tests for core/prompts.ts against the locked v1.0.0 contract.
// Written before the modules exist; every assertion here is part of the contract the
// implementation must satisfy.

import { describe, expect, test } from 'bun:test'
import { HANDOFF_PROMPT_PLACEHOLDERS, HANDOFF_PROMPT_TEMPLATE, SAFETY_CHECK_PROMPT_TEMPLATE } from '../core/prompts'
import { buildHandoffPrompt } from '../core/handoff'
import type { HandoffPromptInputs } from '../core/handoff'

const SAMPLE_INPUTS: HandoffPromptInputs = {
  now: '2026-12-17T12:00:00Z',
  tokens: '42000',
  trigger: 'auto',
  focus: 'FocusSentinel-7f: finish the parser',
  unseenText: 'UnseenSentinel-7f: the user said hi',
  unseenTruncated: false,
  sessionRules: 'RuleSentinel-7f: no force pushes',
  git: 'GitSentinel-7f: clean tree',
  instructionsFile: 'CLAUDE.md',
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
      'INSTRUCTIONS_FILE',
    ])
    for (const name of HANDOFF_PROMPT_PLACEHOLDERS) {
      expect(HANDOFF_PROMPT_TEMPLATE).toContain(`{{${name}}}`)
    }
  })

  // M7: the set of {{\w+}} names in the template equals HANDOFF_PROMPT_PLACEHOLDERS,
  // in both directions: nothing the template uses is unlocked, nothing locked is unused.
  test('M7 the {{\\w+}} names in the template are exactly HANDOFF_PROMPT_PLACEHOLDERS', () => {
    const inTemplate = [...new Set([...HANDOFF_PROMPT_TEMPLATE.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1] as string))]
    const locked = [...HANDOFF_PROMPT_PLACEHOLDERS]
    // Template -> locked: every name the template uses is locked.
    for (const name of inTemplate) {
      expect(locked).toContain(name)
    }
    // Locked -> template: every locked name is used by the template.
    for (const name of locked) {
      expect(inTemplate).toContain(name)
    }
    expect([...inTemplate].sort()).toEqual([...locked].sort())
  })

  test('building with the template and sample inputs leaves zero {{...}} tokens', () => {
    const out = buildHandoffPrompt(HANDOFF_PROMPT_TEMPLATE, SAMPLE_INPUTS)
    expect(out.match(/\{\{[^{}]*\}\}/)).toBeNull()
    expect(out.length).toBeGreaterThan(0)
  })

  // M7: every sentinel in SAMPLE_INPUTS reaches the rendered prompt, so no input can
  // be silently dropped by a template that stops referencing a placeholder.
  test('M7 every SAMPLE_INPUTS sentinel appears in the rendered prompt', () => {
    const out = buildHandoffPrompt(HANDOFF_PROMPT_TEMPLATE, SAMPLE_INPUTS)
    expect(out).toContain(SAMPLE_INPUTS.now)
    expect(out).toContain(SAMPLE_INPUTS.tokens)
    expect(out).toContain(SAMPLE_INPUTS.trigger)
    expect(out).toContain(SAMPLE_INPUTS.focus ?? '')
    expect(out).toContain(SAMPLE_INPUTS.unseenText ?? '')
    expect(out).toContain(SAMPLE_INPUTS.sessionRules)
    expect(out).toContain(SAMPLE_INPUTS.git)
  })

  // The instructions file name is a parameter: Claude Code passes CLAUDE.md, another host
  // passes its own. The CLAUDE.md render keeps the original wording at all three places.
  test('the instructions file name fills all three places; CLAUDE.md keeps the original wording', () => {
    const claude = buildHandoffPrompt(HANDOFF_PROMPT_TEMPLATE, SAMPLE_INPUTS)
    expect(claude).toContain('Never propose edits to a CLAUDE.md as done')
    expect(claude).toContain('missing from memory and CLAUDE.md.')
    expect(claude).toContain('Do not copy rules already in CLAUDE.md or memory.')

    const other = buildHandoffPrompt(HANDOFF_PROMPT_TEMPLATE, { ...SAMPLE_INPUTS, instructionsFile: 'AGENTS.md' })
    expect(other).toContain('Never propose edits to a AGENTS.md as done')
    expect(other).toContain('missing from memory and AGENTS.md.')
    expect(other).toContain('Do not copy rules already in AGENTS.md or memory.')
    expect(other).not.toContain('CLAUDE.md')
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