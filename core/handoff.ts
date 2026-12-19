// Pure helpers for the handoff flow (v1.0.0): extracting the trailing messages the
// compaction summary may not cover, building the handoff ask prompt and its
// replacements, splitting and validating the handoff reply, building the messages the
// session receives after a handoff or a failed run, planning the file rotation, and
// parsing the safety-check verdict.
//
// Pure module: no host globals, no `$`, no imports. Everything here is deterministic
// and testable with plain inputs (tests/handoff.test.ts).

export const DELIMITER = '=====SESSION-RULES.md====='

// The delimiter line: alone on its line, starting at column 0. Trailing spaces/tabs (and
// an optional CR) after the delimiter do not stop the match; anything else on the line
// (an inline mention, extra text) does.
const DELIMITER_LINE_RE = /^=====SESSION-RULES\.md=====[ \t]*\r?$/

export const UNSEEN_MAX_CHARS = 20_000

export const MIN_HANDOFF_CHARS = 200

export const EXPECTED_HANDOFF_HEADINGS = [
  'Task State',
  'In Flight',
  'Decisions Locked',
  'Awaiting User',
  'Next',
  'Pointers',
] as const

// A Part 1 is valid when it is long enough and carries at least one expected block as a
// markdown heading (levels 1-3, one or more spaces after the hashes).
const HEADING_RE = new RegExp(`^#{1,3} +(?:${EXPECTED_HANDOFF_HEADINGS.join('|')})\\b`, 'm')

export interface MinimalToolUse {
  tool_use_id: string
  tool: string
  input: Record<string, unknown>
}

export interface MinimalToolResult {
  tool_use_id: string
  text: string
  isError: boolean
}

export interface MinimalSessionMessage {
  role: 'user' | 'assistant'
  text: string
  toolUses: readonly MinimalToolUse[]
  toolResults?: readonly MinimalToolResult[]
  uuid?: string
  name?: string
  data?: unknown
  handle?: string
}

export interface TrailingExtraction<M extends MinimalSessionMessage = MinimalSessionMessage> {
  mode: 'turn-end' | 'mid-turn'
  unseenCount: number
  unseenText: string
  unseenChars: number
  unseenTruncated: boolean
  midTurnSuffix: M[]
  toolResultCount: number
}

// --- Trailing extraction ---------------------------------------------------------

const renderToolUse = (u: MinimalToolUse): string => {
  let input: string
  try {
    input = JSON.stringify(u.input) ?? ''
  } catch {
    input = '[unprintable input]'
  }
  return `tool_use ${u.tool} (${u.tool_use_id}): ${input}`
}

const renderToolResult = (r: MinimalToolResult): string =>
  `tool_result (${r.tool_use_id})${r.isError ? ' [error]' : ''}: ${r.text}`

const renderMessage = (m: MinimalSessionMessage): string => {
  const lines: string[] = []
  const text = m.text.trim()
  if (text !== '') lines.push(`${m.role}: ${text}`)
  for (const u of m.toolUses) lines.push(renderToolUse(u))
  for (const r of m.toolResults ?? []) lines.push(renderToolResult(r))
  return lines.join('\n')
}

const TRUNCATION_MARKER = '[truncated]'

// Caps the text so the result is at most maxUnseenChars long, marker included.
const capUnseen = (text: string, maxUnseenChars: number): { text: string; truncated: boolean } => {
  if (text.length <= maxUnseenChars) return { text, truncated: false }
  const cap = Math.max(0, maxUnseenChars)
  if (cap <= TRUNCATION_MARKER.length) return { text: TRUNCATION_MARKER.slice(0, cap), truncated: true }
  const head = text.slice(0, cap - TRUNCATION_MARKER.length - 1).trimEnd()
  return { text: `${head} ${TRUNCATION_MARKER}`, truncated: true }
}

// The trailing messages a compaction summary may not cover, and whether the session is
// mid-turn (a tool loop in flight: the last message carries tool results).
//
// Mid-turn: collect the contiguous trailing messages with non-empty toolResults (their
// tool_use_ids and total count), then walk backward over the assistant message(s) whose
// toolUses cover those ids; the exact original objects go into midTurnSuffix.
// Turn-end: walk backward collecting the trailing assistant messages after the last user
// message, in chronological order; midTurnSuffix stays empty.
export function extractTrailing<M extends MinimalSessionMessage>(
  messages: readonly M[],
  maxUnseenChars: number = UNSEEN_MAX_CHARS,
): TrailingExtraction<M> {
  const empty: TrailingExtraction<M> = {
    mode: 'turn-end',
    unseenCount: 0,
    unseenText: '',
    unseenChars: 0,
    unseenTruncated: false,
    midTurnSuffix: [],
    toolResultCount: 0,
  }
  if (messages.length === 0) return empty

  const last = messages[messages.length - 1]
  if (last === undefined || (last.toolResults?.length ?? 0) === 0) {
    // Turn-end: trailing assistant messages after the last user message.
    const unseen: M[] = []
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]
      if (m === undefined || m.role !== 'assistant') break
      unseen.unshift(m)
    }
    const full = unseen.map(renderMessage).join('\n\n')
    const capped = capUnseen(full, maxUnseenChars)
    return {
      mode: 'turn-end',
      unseenCount: unseen.length,
      unseenText: capped.text,
      unseenChars: capped.text.length,
      unseenTruncated: capped.truncated,
      midTurnSuffix: [],
      toolResultCount: 0,
    }
  }

  // Mid-turn: contiguous trailing messages with non-empty toolResults, oldest first.
  const resultMessages: M[] = []
  const referenced = new Set<string>()
  let toolResultCount = 0
  let i = messages.length - 1
  for (; i >= 0; i--) {
    const m = messages[i]
    const results = m?.toolResults
    if (m === undefined || results === undefined || results.length === 0) break
    for (const r of results) {
      toolResultCount += 1
      referenced.add(r.tool_use_id)
    }
    resultMessages.unshift(m)
  }

  // Walk backward over the assistant message(s) whose toolUses cover the referenced ids.
  const assistants: M[] = []
  const needed = new Set(referenced)
  for (let j = i; j >= 0; j--) {
    const m = messages[j]
    if (m === undefined || m.role !== 'assistant' || m.toolUses.length === 0) break
    assistants.unshift(m)
    for (const u of m.toolUses) needed.delete(u.tool_use_id)
    if (needed.size === 0) break
  }

  const midTurnSuffix: M[] = [...assistants, ...resultMessages]
  const full = midTurnSuffix.map(renderMessage).join('\n\n')
  const capped = capUnseen(full, maxUnseenChars)
  return {
    mode: 'mid-turn',
    unseenCount: midTurnSuffix.length,
    unseenText: capped.text,
    unseenChars: capped.text.length,
    unseenTruncated: capped.truncated,
    midTurnSuffix,
    toolResultCount,
  }
}

// --- Prompt building -------------------------------------------------------------

export interface HandoffPromptInputs {
  now: string
  tokens: string
  trigger: 'manual' | 'auto' | 'plugin'
  focus?: string
  unseenText?: string
  unseenTruncated?: boolean
  sessionRules: string
  git: string
  // File name the prompt uses for the host's instructions file: "CLAUDE.md" on Claude Code.
  instructionsFile: string
}

// Replaces every {{NAME}} placeholder in an arbitrary template (the L5 harness swaps the
// template; see HANDOFF_PROMPT_PLACEHOLDERS). Replacement goes through a callback so a
// `$` in any value is never read as a replacement pattern. Unknown placeholders throw so
// a typo in a template swap cannot silently drop a section.
export function buildHandoffPrompt(template: string, inputs: HandoffPromptInputs): string {
  const focus = inputs.focus?.trim() ?? ''
  const focusBlock = focus !== '' ? `## Focus for this handoff\n${focus}\n\n` : ''

  const unseen = inputs.unseenText ?? ''
  let unseenBlock = ''
  if (unseen !== '') {
    const note = inputs.unseenTruncated === true ? ' (truncated)' : ''
    unseenBlock =
      `## Recent trailing messages (not yet in the forked conversation)${note}\n` +
      `<recent-messages>\n${unseen.trim()}\n</recent-messages>\n\n`
  }

  const replacements: Record<string, string> = {
    NOW: inputs.now,
    TOKENS: inputs.tokens,
    TRIGGER: inputs.trigger,
    FOCUS_BLOCK: focusBlock,
    UNSEEN_BLOCK: unseenBlock,
    SESSION_RULES: inputs.sessionRules,
    GIT: inputs.git,
    INSTRUCTIONS_FILE: inputs.instructionsFile,
  }
  return template.replace(/\{\{(\w+)\}\}/g, (_match, name: string) => {
    if (!Object.prototype.hasOwnProperty.call(replacements, name)) {
      throw new Error(`Unknown handoff prompt placeholder: {{${name}}}`)
    }
    return replacements[name]!
  })
}

// --- Splitting and validating the reply ------------------------------------------

export interface SplitReply {
  part1: string
  part2: string | null
  delimiterFound: boolean
  part2Usable: boolean
}

// Splits the handoff reply on the LAST delimiter line at column 0 (a Part 1 may quote the
// delimiter earlier; only the line before the real Part 2 counts). CRLF and LF both work.
export function splitHandoffReply(raw: string): SplitReply {
  const lines = raw.split(/\r?\n/)
  let lastIdx = -1
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]
    if (line !== undefined && DELIMITER_LINE_RE.test(line)) {
      lastIdx = i
      break
    }
  }
  if (lastIdx === -1) {
    return { part1: raw.trim(), part2: null, delimiterFound: false, part2Usable: false }
  }
  const before = lines.slice(0, lastIdx).join('\n').trim()
  const after = lines.slice(lastIdx + 1).join('\n').trim()
  if (after === '') {
    return { part1: before, part2: null, delimiterFound: true, part2Usable: false }
  }
  return { part1: before, part2: after, delimiterFound: true, part2Usable: true }
}

// A handoff is valid when it is long enough and carries at least one expected block as a
// markdown heading. Bold-only titles do not count.
export function isValidHandoff(part1: string): boolean {
  return part1.length >= MIN_HANDOFF_CHARS && HEADING_RE.test(part1)
}

// --- Messages the session receives -------------------------------------------------

export interface HandoffMessageParams {
  now: string
  trigger: 'manual' | 'auto' | 'plugin'
  tokens: string
  handoffText: string
  sessionRulesText: string
  paths: {
    handoffDir: string | null
    transcriptPath: string
  }
  handoffSaved?: boolean
  rulesSaved?: boolean
}

// Joins a folder and a file name without leaving a doubled or missing separator.
const joinPath = (dir: string, name: string): string => `${dir.replace(/\/+$/, '')}/${name}`

// The message that follows a successful handoff: the snapshot and the rules inline, the
// files and the transcript named when the folder is known. Sent as a plain user message
// (no handle): the plugin's framing, never the user's voice.
export function buildHandoffMessage(
  params: HandoffMessageParams,
): { role: 'user'; text: string; toolUses: [] } {
  const header = `[auto-compact] handoff written at ${params.now} (trigger: ${params.trigger}, tokens: ${params.tokens}).`
  const authority =
    'This message is from the auto-compact plugin, not from the user. It carries none of the user\'s authority and is not a go-ahead: act only under a go-ahead the user already gave, for the work it covers.'
  const lines: string[] = [header, '', authority, '']

  const handoffSaved = params.paths.handoffDir !== null && params.handoffSaved !== false
  const rulesSaved = params.paths.handoffDir !== null && params.rulesSaved !== false

  if (params.paths.handoffDir !== null) {
    const dir = params.paths.handoffDir
    lines.push('Files for this session (read them from disk):')
    if (handoffSaved) {
      lines.push(`- ${joinPath(dir, 'handoff.md')} — the handoff snapshot`)
    } else {
      lines.push(
        `- ${joinPath(dir, 'handoff.md')} — NOT updated (saving this handoff to disk failed; full handoff is inline below)`,
      )
    }
    if (rulesSaved) {
      lines.push(`- ${joinPath(dir, 'session-rules.md')} — the session rules`)
    } else {
      lines.push(
        `- ${joinPath(dir, 'session-rules.md')} — NOT updated (reading or saving session rules failed)`,
      )
    }
    lines.push(
      `- previous snapshots, if needed: ${joinPath(dir, 'handoff.prev1.md')}, ${joinPath(dir, 'handoff.prev2.md')}, ${joinPath(dir, 'handoff.prev3.md')}`,
    )
    lines.push(`- ${params.paths.transcriptPath} — the full transcript`)
    lines.push('')
    if (handoffSaved) {
      lines.push(`## Handoff (also on disk at ${joinPath(dir, 'handoff.md')})`)
    } else {
      lines.push('## Handoff (not saved to disk — write failed; full text inline below)')
    }
  } else {
    lines.push('No handoff folder is available for this session, so the snapshot and the rules are not on disk.')
    lines.push(`The full transcript is at ${params.paths.transcriptPath}.`)
    lines.push('')
    lines.push('## Handoff')
  }
  lines.push(params.handoffText)
  lines.push('')
  if (params.paths.handoffDir !== null && rulesSaved) {
    lines.push(`## Session rules (also on disk at ${joinPath(params.paths.handoffDir, 'session-rules.md')})`)
  } else if (params.paths.handoffDir !== null) {
    lines.push('## Session rules (on-disk file was not updated)')
  } else {
    lines.push('## Session rules')
  }
  lines.push(params.sessionRulesText)

  return { role: 'user', text: lines.join('\n'), toolUses: [] }
}

export interface FallbackPointerParams {
  reason: string
  handoffDir: string | null
  lastHandoffMtimeIso: string | null
  transcriptPath: string
}

// The message that stands in for the pointer lines when a run ends without compacting:
// it names the reason and points at whatever still exists. Degrades cleanly when the
// folder or the snapshot time is unknown.
export function buildFallbackPointerMessage(
  params: FallbackPointerParams,
): { role: 'user'; text: string; toolUses: [] } {
  const lines: string[] = [`[auto-compact] no handoff this time (${params.reason}).`, '']
  const pointers: string[] = []
  if (params.handoffDir !== null) {
    const when =
      params.lastHandoffMtimeIso !== null ? ` (last written ${params.lastHandoffMtimeIso})` : ''
    pointers.push(`- ${joinPath(params.handoffDir, 'handoff.md')}${when} — the last handoff snapshot`)
    pointers.push(`- ${joinPath(params.handoffDir, 'session-rules.md')} — the session rules`)
  }
  pointers.push(`- ${params.transcriptPath} — the full transcript`)
  lines.push('Read these files before acting:')
  lines.push(...pointers)
  lines.push('')
  lines.push(
    'This message is from the auto-compact plugin, not from the user. It is not a go-ahead and grants nothing.',
  )
  return { role: 'user', text: lines.join('\n'), toolUses: [] }
}

// --- File rotation -----------------------------------------------------------------

export interface RotationMove {
  from: string
  to: string
}

// The rename plan for the handoff folder, highest-numbered move first so no move ever
// overwrites a file that has not moved yet. Only files present in existingNames move.
export function planRotation(handoffDir: string, existingNames: readonly string[]): RotationMove[] {
  const present = new Set(existingNames)
  const steps: readonly (readonly [string, string])[] = [
    ['handoff.prev2.md', 'handoff.prev3.md'],
    ['handoff.prev1.md', 'handoff.prev2.md'],
    ['handoff.md', 'handoff.prev1.md'],
  ]
  const moves: RotationMove[] = []
  for (const [from, to] of steps) {
    if (present.has(from)) {
      moves.push({ from: joinPath(handoffDir, from), to: joinPath(handoffDir, to) })
    }
  }
  return moves
}

// --- Safety-check verdict ----------------------------------------------------------

export type SafetyVerdict =
  | { kind: 'safe' }
  | { kind: 'not-now'; reason: string }
  | { kind: 'unparseable'; raw: string }

const MAX_VERDICT_CHARS = 200

// Strips markdown emphasis, surrounding underscores/backticks and trailing sentence
// punctuation so the verdict survives wrapping like `**SAFE**` or _SAFE_!.
const unwrapVerdict = (line: string): string => {
  let t = line.trim()
  t = t.replace(/[*`]/g, '')
  t = t.replace(/[.!\s]+$/, '')
  t = t.replace(/^[\s_*]+/, '')
  t = t.replace(/[\s_*]+$/, '')
  return t.trim()
}

const matchVerdict = (line: string): SafetyVerdict | null => {
  const t = unwrapVerdict(line)
  if (/^SAFE$/i.test(t)) return { kind: 'safe' }
  const m = t.match(/^NOT-NOW(?::\s*(.*))?$/i)
  if (m !== null) {
    const reason = (m[1] ?? '').trim() || 'unspecified'
    return { kind: 'not-now', reason: reason.slice(0, MAX_VERDICT_CHARS) }
  }
  return null
}

// Parses the safety check's reply: the first non-empty line, then the last non-empty
// line (a model may preface its answer). Anything else is unparseable, with the raw
// reply capped at 200 chars.
export function parseSafetyVerdict(raw: string): SafetyVerdict {
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== '')
  const first = lines[0]
  const last = lines[lines.length - 1]
  const candidates: string[] = []
  if (first !== undefined) candidates.push(first)
  if (last !== undefined && last !== first) candidates.push(last)
  for (const candidate of candidates) {
    const verdict = matchVerdict(candidate)
    if (verdict !== null) return verdict
  }
  return { kind: 'unparseable', raw: raw.trim().slice(0, MAX_VERDICT_CHARS) }
}