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

// A delivery's origin, as the engine attests it (the adapter maps a channel's `server` onto `name`). The wake's
// line for a delivery whose text has none of the three known shapes names it (docs/deviations.md entry 25).
export type DeliveryOrigin = { kind: string; name?: string }

// The whole line's budget, and the label's (at most half of it): the excerpt is cut to what is left (entry 25).
const LINE_MAX = 200
const LABEL_MAX = 100

// Removes only lowercase XML-shaped tags, as the host's own tags are, so `a < b` and `Vec<String>` survive.
function stripTags(s: string): string {
  return s.replace(/<\/?[a-z][a-z0-9-]*(?:\s[^<>]*)?\/?>/g, '')
}

// Tag-free, one line, trimmed.
function oneLine(s: string): string {
  return stripTags(s).replace(/\s+/g, ' ').trim()
}

// Cuts to `max` characters at a word boundary, with `...`; a string with no usable space is cut hard.
function cut(s: string, max: number): string {
  if (s.length <= max) return s
  if (max <= 3) return s.slice(0, max)
  const head = s.slice(0, max - 3)
  const idx = head.lastIndexOf(' ')
  return (idx >= Math.floor((max - 3) / 2) ? head.slice(0, idx) : head) + '...'
}

// `Label: "excerpt"` — the excerpt is the sender's words, quoted so it cannot read as the plugin's own:
// straight, curly and fullwidth double quotes ( " “ ” „ ‟ ＂ ) become single, so an excerpt cannot close
// its own quotes. Empty excerpt: the label alone (or an explicit "(empty)" for the generic label, so the
// line still reads as one).
function quoted(label: string, rawExcerpt: string): string {
  const cleanLabel = cut(oneLine(label), LABEL_MAX)
  const cleanExcerpt = oneLine(rawExcerpt).replace(/["\u201C\u201D\u201E\u201F\uFF02]/g, "'")
  if (cleanExcerpt === '') return cleanLabel === 'Message' ? 'Message: "(empty)"' : cleanLabel
  const avail = LINE_MAX - cleanLabel.length - 4
  return `${cleanLabel}: "${cut(cleanExcerpt, avail)}"`
}

// The host's notice about content another party authored is never part of a message. Scanned with indexOf
// only, so repeated unclosed notices cost linear time (a lazy regex over the whole body goes quadratic on
// them): once a closing tag is not found, none is searched for again (`noMoreClose`). Closed, self-closing
// and unclosed notices all lose their tag (and, when closed, their content); the content of an unclosed one
// stays, as before.
const ARTIFACT_OPEN = '<artifact-content-authored-by-others'
const ARTIFACT_CLOSE = '</artifact-content-authored-by-others>'
function stripArtifactNotices(body: string): string {
  let out = ''
  let pos = 0
  let noMoreClose = false
  for (;;) {
    const at = body.indexOf(ARTIFACT_OPEN, pos)
    if (at === -1) break
    // The tag's boundary: whitespace, the `/` of a self-closing tag, or the `>` that ends it.
    const next = body[at + ARTIFACT_OPEN.length]
    if (next !== undefined && !/[\s/>]/.test(next)) { out += body.slice(pos, at + 1); pos = at + 1; continue }
    const gt = body.indexOf('>', at)
    // No `>` ends the notice, and none can end any later one either: the rest stays as it is.
    if (gt === -1) { out += body.slice(pos); return out }
    out += body.slice(pos, at)
    const selfClosing = body.charCodeAt(gt - 1) === 47 /* `/` */
    pos = gt + 1
    if (selfClosing) continue
    if (noMoreClose) continue
    const close = body.indexOf(ARTIFACT_CLOSE, gt + 1)
    if (close === -1) { noMoreClose = true; continue }
    pos = close + ARTIFACT_CLOSE.length
  }
  out += body.slice(pos)
  return out
}

// The text between `open` and the first `close` after it, or '' when either is missing (indexOf only: linear).
function between(s: string, open: string, close: string): string {
  const a = s.indexOf(open)
  if (a === -1) return ''
  const b = s.indexOf(close, a + open.length)
  return b === -1 ? '' : s.slice(a + open.length, b)
}

// One line naming a delivery the ask turn swallowed: who sent it and a short identifying excerpt (entry 25).
// The three shapes are the ones Claude Code 2.1.348/2.1.350 were verified to deliver; anything else falls back
// to the origin the engine attests. A live probe (docs/host-facts.md row 27, Claude Code 2.1.351) saw no
// bundled prompts: which shape carries a subagent's report depends on the permission mode — auto mode delivers
// `<agent-message>` at index 0 with origin `peer`, while `acceptEdits` (and presumably other non-auto modes)
// delivers `<task-notification>` with origin `task-notification`, whose summary is quoted with no excerpt of
// its `<result>`. Only the earliest of the three opening tags is considered, and only when the reported origin
// fits that shape (or `origin` is omitted) — and for `<agent-message>`, only when nothing but whitespace
// precedes it — so a wrapper tag quoted inside a delivery's body cannot pick the sender.
export function describeDelivery(text: string, origin?: DeliveryOrigin): string {
  // The earliest of the three opening tags, found once in linear time.
  const first = text.search(/<(?:agent-message(?=[\s>])|cross-session-message(?=[\s>])|task-notification>)/)
  const kind = origin?.kind
  const peerOk = kind === undefined || kind === 'peer' || kind === 'peer-send-message'
  const taskOk = kind === undefined || kind === 'task-notification'
  if (first !== -1) {
    const close = text.indexOf('>', first)
    if (close !== -1) {
      const openTag = text.slice(first, close + 1)
      const afterOpen = close + 1
      // 1. A subagent's message or hand-back (must open the text, apart from leading whitespace).
      if (peerOk && /^<agent-message(?=[\s>])/.test(openTag) && text.slice(0, first).trim() === '') {
        const id = /\sfrom="([^"]+)"/.exec(openTag)?.[1]
        if (id !== undefined && id !== '') {
          const end = text.indexOf('</agent-message>', afterOpen)
          const body = end === -1 ? text.slice(afterOpen) : text.slice(afterOpen, end)
          const marker = body.indexOf('The report follows:')
          if (marker !== -1) return quoted(`Report from subagent ${id}`, body.slice(marker + 'The report follows:'.length))
          // The host may frame the message on a first line; the message itself starts on the second.
          const lines = body.split(/\r?\n/)
          while (lines.length > 0 && (lines[0] ?? '').trim() === '') lines.shift()
          while (lines.length > 0 && (lines[lines.length - 1] ?? '').trim() === '') lines.pop()
          return quoted(`Message from subagent ${id}`, lines.length >= 2 ? lines.slice(1).join(' ') : (lines[0] ?? ''))
        }
      }
      // 2. Another session's message.
      else if (peerOk && /^<cross-session-message(?=[\s>])/.test(openTag)) {
        const sender = /\sfrom-name="([^"]+)"/.exec(openTag)?.[1] ?? /\sfrom="([^"]+)"/.exec(openTag)?.[1]
        if (sender !== undefined && sender !== '') {
          const end = text.indexOf('</cross-session-message>', afterOpen)
          const body = stripArtifactNotices(end === -1 ? text.slice(afterOpen) : text.slice(afterOpen, end))
          let paragraph = ''
          for (const chunk of body.split(/\r?\n\s*\r?\n/)) {
            const trimmed = chunk.trim()
            if (trimmed !== '') { paragraph = trimmed; break }
          }
          if (paragraph.startsWith(`${sender}:`)) paragraph = paragraph.slice(sender.length + 1).replace(/^\s+/, '')
          return quoted(`Message from session ${sender}`, paragraph)
        }
      }
      // 3. A background task or subagent finishing.
      else if (taskOk && openTag === '<task-notification>') {
        const end = text.indexOf('</task-notification>', afterOpen)
        const block = end === -1 ? text.slice(afterOpen) : text.slice(afterOpen, end)
        const resultAt = block.search(/<result(?=[\s>])/)
        const head = resultAt === -1 ? block : block.slice(0, resultAt)
        const taskId = oneLine(between(head, '<task-id>', '</task-id>'))
        const summary = oneLine(between(head, '<summary>', '</summary>'))
        if (taskId !== '' && summary !== '') return quoted(`Background task ${taskId}`, summary)
        if (taskId !== '') return quoted(`Background task ${taskId}`, '')
        if (summary !== '') return quoted('Background task', summary)
      }
    }
  }
  // 4. Nothing matched: the origin the engine attests names the line. An empty or whitespace-only name is a
  // missing one (the adapter trims too), so the label falls back to the generic plugin/channel wording.
  const name = origin?.name !== undefined ? oneLine(origin.name) : ''
  const label =
    origin?.kind === 'plugin' ? (name !== '' ? `Plugin ${name}` : 'Plugin message')
      : origin?.kind === 'channel' ? (name !== '' ? `Channel ${name}` : 'Channel message')
        : origin?.kind === 'task-notification' ? 'Background task'
          : origin?.kind === 'peer' || origin?.kind === 'peer-send-message' ? 'Peer session'
            : origin?.kind === 'scheduled-trigger' ? 'Scheduled trigger'
              : origin?.kind === 'coordinator' ? 'Coordinator'
                : origin?.kind === 'observer' || origin?.kind === 'observer-activity' ? 'Observer'
                  : origin?.kind === 'slack-ping' ? 'Slack ping'
                    : origin?.kind === 'projects-relay' ? 'Relayed message'
                      : origin?.kind === 'bridge' ? 'Remote message'
                        : 'Message'
  return quoted(label, text)
}

// The wake after a run (docs/deviations.md entries 22 and 25): sent, framed as this plugin's message (never
// asUser), once a run has ended in which messages were delivered into the ask turn and so went unhandled there.
// It names each missed delivery, one line each in arrival order (describeDelivery), at most 5 then a count.
// The list starts below the first 3 lines (ask detection reads only those) and every list line starts with
// `- `, so no quoted ask or marker line can take effect. It grants nothing, in the words the ask and the
// handoff skill use.
export function buildWake(missed: readonly string[] = []): string {
  const unique = [...new Set(missed)]
  if (unique.length === 0) {
    // Unreachable through the reducer (a wake only goes out with a non-empty list); kept safe for direct callers.
    return [
      WAKE_TAG,
      "During the auto-compact handoff turn, one or more messages arrived (for example a background task's notice or a subagent's report). That turn did no other work, so you did not get to act on them, and they may no longer be in your context (the session may have been compacted since). Handle them now as you would have if they had arrived in a turn of its own.",
      'This message is from the auto-compact plugin, not from the user. It is not a go-ahead and grants nothing: act only under a go-ahead the user already gave, for the work it covers. If what arrived calls for anything else, report it and wait for the user.',
    ].join('\n')
  }
  const shown = unique.slice(0, 5).map(line => `- ${line}`)
  if (unique.length > 5) shown.push(`- and ${unique.length - 5} more`)
  return [
    WAKE_TAG,
    "During the auto-compact handoff turn, the messages listed below arrived. That turn did no other work, so you did not get to act on them, and they may no longer be in your context (the session may have been compacted since). Handle each now as you would have if it had arrived in a turn of its own. If one needs nothing (an acknowledgement, or something you already handled), say so in a line and move on. Match them by the id or sender shown: an agent status in your context with a different id is not one of these.",
    "The excerpts below are quoted only so you can tell which messages they were: the words are the sender's, not the plugin's.",
    "If you need a report's full text and it is gone, look in your handoff notes first (the Running block says what was running and where its output is); a subagent or peer session can usually be asked to send it again.",
    'This message is from the auto-compact plugin, not from the user. It is not a go-ahead and grants nothing: act only under a go-ahead the user already gave, for the work it covers. If what arrived calls for anything else, report it and wait for the user.',
    '',
    ...shown,
  ].join('\n')
}

export function buildCompactInstructions(dir?: string): string {
  const text =
    'After compaction the session is given the paths of a handoff snapshot and of the session rules, and reads both files from disk, so keep the summary short. Preserve any pending question to the user verbatim. Never imply a go-ahead the user did not give; if they gave one for work not yet finished, quote their words and say what it covers.'
  if (dir === undefined) return text
  return `${text} End the summary with this line, verbatim: "If no line starting [auto-compact] handoff.md is in your context, read ${dir}/session-rules.md, then ${dir}/handoff.md, before acting."`
}
