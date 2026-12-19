// Context size from `ctx.session.context()` messages (pure; no host calls).
//
// What is measured: the last assistant message that carries usage numbers, taken after the
// last completed compaction. Its `tokens` are the usage of the model call that produced it, so
// they cover the prompt that went in and what the model wrote. Two things are not in those
// numbers and are added as an estimate at a fixed ratio of 3 characters per token:
//   - the tool results INSIDE that same message (they ran after the model call; the 2.6.4
//     probe saw 3.05-3.1 chars per token on real tool output, so chars/4 under-counts);
//   - any message after it (a new user prompt, a synthetic note, a half-written reply).
// Right after a compaction the context holds only the compaction message, so there is no
// measurement: the result is null, which means "unknown, do not trigger".
//
// Reasoning ("thinking") tokens are left out by default. The model's thinking text is not
// sent back in the next prompt, so counting it would overstate the next prompt, by up to
// 8,649 tokens of 44,124 in the 2.6.4 probe. `includeReasoning` puts them back in.

import type { AssistantPart, SessionMsg, TokenUsage } from './types'

export const CHARS_PER_TOKEN = 3

export interface Measurement {
  // measured + estimated trailing tokens: the number the thresholds compare against.
  tokens: number
  // Usage numbers of the measured message, per the reasoning choice.
  measured: number
  // Reasoning tokens in the measured message, whether or not they were counted.
  reasoning: number
  // Estimated tokens for the unmeasured trailing material.
  trailing: number
  trailingChars: number
  // Index of the measured message in the list, and the number of messages after it.
  index: number
  after: number
}

const sumUsage = (t: TokenUsage, includeReasoning: boolean): number =>
  (t.input ?? 0) +
  (t.output ?? 0) +
  (t.cache?.read ?? 0) +
  (t.cache?.write ?? 0) +
  (includeReasoning ? (t.reasoning ?? 0) : 0)

const textChars = (value: unknown): number => {
  if (value === null || value === undefined) return 0
  if (typeof value === 'string') return value.length
  if (Array.isArray(value)) return value.reduce<number>((n, v) => n + textChars(v), 0)
  if (typeof value === 'object') {
    const text = (value as { text?: unknown }).text
    if (typeof text === 'string') return text.length
    try {
      return JSON.stringify(value).length
    } catch {
      return 0
    }
  }
  return String(value).length
}

// Characters of a tool part's result (a completed result, or the body of an error).
export const toolResultChars = (part: AssistantPart): number => {
  if (part.type !== 'tool' || part.state === undefined) return 0
  return textChars(part.state.content) + textChars(part.state.error)
}

// Characters of everything a message adds to the next prompt (used for messages after the
// measured one, which have no usage numbers yet).
export const messageChars = (m: SessionMsg): number => {
  switch (m.type) {
    case 'assistant': {
      let n = 0
      for (const p of m.content ?? []) {
        if (p.type === 'text') n += p.text?.length ?? 0
        else if (p.type === 'tool') {
          n += textChars(p.state?.input) + toolResultChars(p)
        }
        // reasoning parts are not sent back
      }
      return n
    }
    case 'shell':
      return (m.command?.length ?? 0) + (m.output?.output?.length ?? 0)
    case 'compaction':
      return m.summary?.length ?? 0
    case 'idle':
      return 0
    default:
      return m.text?.length ?? 0
  }
}

export function measureContext(
  messages: readonly SessionMsg[],
  options: { includeReasoning?: boolean } = {},
): Measurement | null {
  const includeReasoning = options.includeReasoning === true
  let lastCompaction = -1
  messages.forEach((m, i) => {
    if (m.type === 'compaction' && m.status === 'completed') lastCompaction = i
  })
  let index = -1
  messages.forEach((m, i) => {
    if (i > lastCompaction && m.type === 'assistant' && m.tokens !== undefined && m.tokens !== null) index = i
  })
  if (index === -1) return null

  const last = messages[index]!
  const measured = sumUsage(last.tokens!, includeReasoning)
  let trailingChars = 0
  for (const p of last.content ?? []) trailingChars += toolResultChars(p)
  for (let i = index + 1; i < messages.length; i++) trailingChars += messageChars(messages[i]!)
  const trailing = Math.ceil(trailingChars / CHARS_PER_TOKEN)
  return {
    tokens: measured + trailing,
    measured,
    reasoning: last.tokens!.reasoning ?? 0,
    trailing,
    trailingChars,
    index,
    after: messages.length - index - 1,
  }
}

// ctx.session.context() answers with a list or with { data: list }; accept both.
export function messagesOf(res: unknown): SessionMsg[] {
  if (Array.isArray(res)) return res as SessionMsg[]
  const data = (res as { data?: unknown } | null | undefined)?.data
  return Array.isArray(data) ? (data as SessionMsg[]) : []
}
