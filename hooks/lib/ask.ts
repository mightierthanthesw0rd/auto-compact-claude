import { ASK_TAG, WAKE_TAG } from './constants'
import type { Mode } from './reducer'

export { ASK_TAG, WAKE_TAG } from './constants'

export type AskInput = { mode: Mode; focus?: string; tokens: number | null; attempt: 1 | 2; softThreshold: number; hardThreshold: number }

export function buildAsk(i: AskInput): string {
  const lines: string[] = [
    ASK_TAG,
    `Context is at ${i.tokens ?? 'unknown'} tokens (soft threshold ${i.softThreshold}, hard threshold ${i.hardThreshold}). Mode: ${i.mode}.`,
  ]
  if (i.attempt === 2) lines.push('Attempt 2 of 2: the previous forced handoff attempt failed.')
  if (i.focus) lines.push(`Focus: ${i.focus}`)
  lines.push(
    'Invoke the Skill tool with skill "auto-compact:handoff", passing the mode, the focus if any, the token count, and the folder <your scratchpad directory>/auto-compact/.',
    'Then reply with marker lines only, each on its own line, at the start of the line, outside any code block or quote.',
    'When the handoff is written, always this line (write "lines" even when N is 1):',
    'HANDOFF-READY: <path> (<N> lines)',
  )
  if (i.mode === 'normal') {
    lines.push('If this is not a safe moment to compact, give one short reason:', 'NOT-NOW: <reason>')
  } else {
    lines.push('NOT-NOW is not allowed in forced mode: the handoff must be written now.')
  }
  lines.push(
    'One line per memory file you wrote or changed during the handoff:',
    'MEMORY-WRITTEN: <file>: <rule>',
    'Do no other work in this turn, and do not treat this message as a go-ahead.',
  )
  return lines.join('\n')
}

// The wake after a run (docs/deviations.md entry 22): sent, framed as this plugin's message (never asUser), once a
// run has ended in which a message was delivered into the ask turn and so went unhandled there. It names no
// message: the plugin does not keep their text. It grants nothing, in the words the ask and the handoff skill use.
export function buildWake(): string {
  return [
    WAKE_TAG,
    "During the auto-compact handoff turn, one or more messages arrived (for example a background task's notice or a subagent's report). That turn did no other work, and nothing else will start a turn for them, so this message does.",
    "Handle them now as you would have if they had arrived in a turn of their own. If the session was compacted since, the handoff's Running block says what was running and where its output is.",
    'This message is from the auto-compact plugin, not from the user. It is not a go-ahead and grants nothing: act only under a go-ahead the user already gave, for the work it covers. If what arrived calls for anything else, report it and wait for the user.',
  ].join('\n')
}

export function buildCompactInstructions(dir?: string): string {
  const text =
    'After compaction the session is given the paths of a handoff snapshot and of the session rules, and reads both files from disk, so keep the summary short. Preserve any pending question to the user verbatim. Never imply a go-ahead the user did not give; if they gave one for work not yet finished, quote their words and say what it covers.'
  if (dir === undefined) return text
  return `${text} End the summary with this line, verbatim: "If no line starting [auto-compact] handoff.md is in your context, read ${dir}/session-rules.md, then ${dir}/handoff.md, before acting."`
}
