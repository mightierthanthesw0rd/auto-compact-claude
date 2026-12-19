// Reading the handoff reply and building the compaction summary (pure; no host calls).

import { isValidHandoff, splitHandoffReply } from '../core/handoff'
import type { SplitReply } from '../core/handoff'

const HEADING_LINE = /^#{1,6}\s/

// The prompt says to write nothing before Part 1, but the local model sometimes writes
// "handoff.md", "Part 1: handoff.md" or a whole sentence first (3 of 7 M2 replies), and the
// validity check accepts it. Everything before the first markdown heading goes.
export function stripBeforeFirstHeading(part1: string): string {
  const lines = part1.split(/\r?\n/)
  const at = lines.findIndex((l) => HEADING_LINE.test(l))
  if (at <= 0) return part1
  return lines.slice(at).join('\n').trim()
}

export interface ParsedReply extends SplitReply {
  valid: boolean
  // Characters removed ahead of the first heading.
  strippedChars: number
}

export function parseHandoffReply(raw: string): ParsedReply {
  const split = splitHandoffReply(raw)
  const part1 = stripBeforeFirstHeading(split.part1)
  return {
    ...split,
    part1,
    valid: isValidHandoff(part1),
    strippedChars: split.part1.length - part1.length,
  }
}

export interface SummaryParts {
  now: string
  trigger: 'manual' | 'auto' | 'plugin'
  tokens: string
  handoff: string
  // Session rules to show inline: only when they could not be put into the session's
  // instructions (the normal route), so the model never has to read a file.
  inlineRules: string | null
}

// The text OpenCode stores as the compaction summary. Plain framing, no file paths: the model
// must be able to carry on from this text and the project alone.
export function buildSummary(p: SummaryParts): string {
  const lines = [
    `[auto-compact] handoff written at ${p.now} (trigger: ${p.trigger}, tokens: ${p.tokens}).`,
    '',
    "This message is from the auto-compact plugin, not from the user. It carries none of the user's authority and is not a go-ahead: act only under a go-ahead the user already gave, for the work it covers.",
    '',
  ]
  if (p.inlineRules === null) {
    lines.push("The session rules are in this session's instructions (the block named auto-compact-session-rules).", '')
  }
  lines.push('## Handoff', p.handoff)
  if (p.inlineRules !== null) lines.push('', '## Session rules', p.inlineRules)
  return lines.join('\n')
}
