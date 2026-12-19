// Turning OpenCode messages into transcript text for the handoff and the safety check, and
// fitting a transcript into a size budget (pure; no host calls).
//
// Line forms follow the Claude Code adapter's renderMessage:
//   user: <text>
//   assistant: <text>
//   tool_use <tool> (<id>): <json input>
//   tool_result (<id>)[ [error]]: <full output>
// Lines of one message are joined by a newline, messages by a blank line. Thinking text is
// left out. Tool results are kept whole until the transcript has to be trimmed.

import { CHARS_PER_TOKEN } from './measure'
import type { HookMessage, HookPart, SessionMsg } from './types'

// A rendered piece. Only tool results are trimmable.
export interface Block {
  prefix: string
  body: string
  trimmable: boolean
}

export type RenderedMessage = Block[]

const block = (prefix: string, body: string, trimmable = false): Block => ({ prefix, body, trimmable })

const stringify = (value: unknown): string => {
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

// The text of a tool result value as the AI message layer stores it.
function resultText(result: HookPart['result']): { text: string; isError: boolean } {
  if (result === undefined || result === null) return { text: '', isError: false }
  const isError = result.type === 'error'
  const value = result.value
  if (result.type === 'content' && Array.isArray(value)) {
    const parts = value.map((v: any) =>
      v?.type === 'text' ? String(v.text ?? '') : `[file ${v?.name ?? v?.uri ?? ''}]`,
    )
    return { text: parts.join('\n'), isError }
  }
  return { text: stringify(value), isError }
}

export function renderHookMessages(messages: ReadonlyArray<HookMessage>): RenderedMessage[] {
  const out: RenderedMessage[] = []
  for (const m of messages) {
    if (m.role === 'system') continue
    const blocks: Block[] = []
    if (typeof m.content === 'string') {
      const t = m.content.trim()
      if (t !== '') blocks.push(block(`${m.role === 'assistant' ? 'assistant' : 'user'}: `, t))
    } else {
      for (const p of m.content) {
        switch (p.type) {
          case 'text': {
            const t = (p.text ?? '').trim()
            if (t !== '') blocks.push(block(`${m.role === 'assistant' ? 'assistant' : 'user'}: `, t))
            break
          }
          case 'tool-call':
            blocks.push(block(`tool_use ${p.name ?? '?'} (${p.id ?? '?'}): `, stringify(p.input ?? {})))
            break
          case 'tool-result': {
            const r = resultText(p.result)
            blocks.push(block(`tool_result (${p.id ?? '?'})${r.isError ? ' [error]' : ''}: `, r.text, true))
            break
          }
          case 'compaction':
            blocks.push(block('earlier_summary: ', (p.text ?? '').trim()))
            break
          case 'media':
            blocks.push(block('user: ', '[media attachment]'))
            break
          default:
            break // reasoning and anything unknown
        }
      }
    }
    if (blocks.length > 0) out.push(blocks)
  }
  return out
}

// The same line forms from `ctx.session.context()` messages (used for the safety-check tail).
export function renderSessionMessages(messages: ReadonlyArray<SessionMsg>): RenderedMessage[] {
  const out: RenderedMessage[] = []
  for (const m of messages) {
    const blocks: Block[] = []
    switch (m.type) {
      case 'user':
        if ((m.text ?? '').trim() !== '') blocks.push(block('user: ', m.text!.trim()))
        break
      case 'synthetic':
      case 'system':
      case 'skill':
        if ((m.text ?? '').trim() !== '') blocks.push(block(`${m.type}: `, m.text!.trim()))
        break
      case 'assistant':
        for (const p of m.content ?? []) {
          if (p.type === 'text') {
            if ((p.text ?? '').trim() !== '') blocks.push(block('assistant: ', p.text!.trim()))
          } else if (p.type === 'tool') {
            blocks.push(block(`tool_use ${p.name ?? '?'} (${p.id ?? '?'}): `, stringify(p.state?.input ?? {})))
            const st = p.state
            if (st !== undefined && (st.status === 'completed' || st.status === 'error')) {
              const body =
                (st.content ?? []).map((c) => (c.type === 'text' ? String(c.text ?? '') : `[file ${c.name ?? c.uri ?? ''}]`)).join('\n') ||
                (st.error !== undefined ? stringify(st.error) : '')
              blocks.push(block(`tool_result (${p.id ?? '?'})${st.status === 'error' ? ' [error]' : ''}: `, body, true))
            }
          }
        }
        break
      case 'shell':
        blocks.push(block(`shell $ ${m.command ?? ''}: `, m.output?.output ?? '', true))
        break
      case 'compaction':
        if ((m.summary ?? '').trim() !== '') blocks.push(block('earlier_summary: ', m.summary!.trim()))
        break
      default:
        break
    }
    if (blocks.length > 0) out.push(blocks)
  }
  return out
}

export const renderBlock = (b: Block): string => b.prefix + b.body
const renderMessage = (m: RenderedMessage): string => m.map(renderBlock).join('\n')
export const joinTranscript = (msgs: RenderedMessage[]): string => msgs.map(renderMessage).join('\n\n')

export const transcriptChars = (msgs: RenderedMessage[]): number => {
  let n = 0
  for (const m of msgs) {
    for (const b of m) n += b.prefix.length + b.body.length + 1
    n += 1
  }
  return n
}

const MIN_KEEP_CHARS = 300
// The trim marker is under this many characters; a result no longer than cap + this stays whole.
const MARKER_ALLOWANCE = 80

const trimBody = (body: string, cap: number): string => {
  if (body.length <= cap + MARKER_ALLOWANCE) return body
  const half = Math.max(MIN_KEEP_CHARS / 2, Math.floor(cap / 2))
  const cut = body.length - 2 * half
  return `${body.slice(0, half)}\n[... ${cut} characters of this tool result trimmed to fit ...]\n${body.slice(body.length - half)}`
}

export interface FitResult {
  messages: RenderedMessage[]
  chars: number
  trimmedBlocks: number
  trimmedChars: number
  droppedMessages: number
}

// Fits the transcript into `maxChars`. First step: cap every tool result at the same size C,
// as large as fits, keeping the head and the tail of each result over the cap (so the largest
// results shrink first and small ones stay whole). If even the smallest cap does not fit, the
// oldest messages are dropped. The input is not modified.
export function fitTranscript(input: RenderedMessage[], maxChars: number): FitResult {
  const copy: RenderedMessage[] = input.map((m) => m.map((b) => ({ ...b })))
  const total = (): number => transcriptChars(copy)
  const result = (trimmedBlocks: number, trimmedChars: number, droppedMessages: number): FitResult => ({
    messages: copy,
    chars: total(),
    trimmedBlocks,
    trimmedChars,
    droppedMessages,
  })
  if (total() <= maxChars) return result(0, 0, 0)

  const trimmable = copy.flat().filter((b) => b.trimmable)
  const sizeAt = (cap: number): number => {
    let n = total()
    for (const b of trimmable) {
      if (b.body.length > cap + MARKER_ALLOWANCE) n -= b.body.length - (cap + MARKER_ALLOWANCE)
    }
    return n
  }
  const floor = 2 * MIN_KEEP_CHARS
  let trimmedBlocks = 0
  let trimmedChars = 0
  const apply = (cap: number): void => {
    for (const b of trimmable) {
      const before = b.body.length
      b.body = trimBody(b.body, cap)
      if (b.body.length !== before) {
        trimmedBlocks += 1
        trimmedChars += before - b.body.length
      }
    }
  }
  if (sizeAt(floor) <= maxChars) {
    // Largest cap that fits, by bisection.
    let lo = floor
    let hi = Math.max(floor, ...trimmable.map((b) => b.body.length))
    while (lo < hi) {
      const mid = Math.floor((lo + hi + 1) / 2)
      if (sizeAt(mid) <= maxChars) lo = mid
      else hi = mid - 1
    }
    apply(lo)
    return result(trimmedBlocks, trimmedChars, 0)
  }
  apply(floor)
  // Still too big: drop the oldest messages, keep the newest.
  let dropped = 0
  while (copy.length > 1 && total() > maxChars) {
    copy.shift()
    dropped += 1
  }
  if (dropped > 0) {
    copy.unshift([block('', `[${dropped} earlier messages left out to fit the model's window]`)])
  }
  return result(trimmedBlocks, trimmedChars, dropped)
}

// The newest part of a transcript for the safety check: tool results are cut to `toolCap`
// (head and tail kept), then whole messages are taken from the end until `maxChars` is used.
export function tailTranscript(input: RenderedMessage[], maxChars: number, toolCap: number): string {
  const clipped = input.map((m) => m.map((b) => (b.trimmable ? { ...b, body: trimBody(b.body, toolCap) } : b)))
  const picked: string[] = []
  let used = 0
  for (let i = clipped.length - 1; i >= 0; i--) {
    const text = renderMessage(clipped[i]!)
    if (used + text.length + 2 > maxChars && picked.length > 0) break
    // A single message over the budget keeps its end.
    picked.push(text.length > maxChars ? text.slice(text.length - maxChars) : text)
    used += text.length + 2
  }
  return picked.reverse().join('\n\n')
}

export const estimateTokens = (chars: number): number => Math.ceil(chars / CHARS_PER_TOKEN)
