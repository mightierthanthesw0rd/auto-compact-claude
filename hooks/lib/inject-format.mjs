// The text a compacted session gets back (spec 4.14, decision 37): one pointer line per file, the
// session's rules first, then its handoff. The files' content is never read here, only whether each
// exists and when it was written: Claude Code re-attaches recently written files after a compaction
// itself, and it writes the post-compact rows only after this hook finishes, so a re-attachment can
// never be proven from here (decision 23 is superseded).
// Plain ES module with no imports: the SessionStart command hook (inject-hook.mjs) runs it under
// node, which cannot load TypeScript. Keep INJECT_BUDGET_CHARS equal to hooks/lib/constants.ts
// (tests/inject.test.ts asserts it); it now only guards against very long paths.
// Decision 27: when the marker's handoff.md is missing, one line names it and any handoff.prev1.md.

/** @typedef {{ name: 'session-rules.md' | 'handoff.md', path: string, mtimeMs: number }} InjectFile */
/** @typedef {{ readText: (path: string) => string, exists: (path: string) => boolean, mtimeMs: (path: string) => number }} InjectIo */

export const INJECT_BUDGET_CHARS = 10_000

export const NO_HANDOFF_NOTE = 'no auto-compact handoff for this session'

// A prefix of at most `n` code units that never ends in half a surrogate pair (it may be one shorter).
/** @param {string} s @param {number} n @returns {string} */
function cut(s, n) {
  const out = s.slice(0, n)
  const last = out.charCodeAt(out.length - 1)
  return last >= 0xd800 && last <= 0xdbff ? out.slice(0, -1) : out
}

// The one line for a file that exists (decision 37). Throws on an mtime that is not a valid date.
/** @param {InjectFile} f @returns {string} */
const pointerLine = f =>
  `[auto-compact] ${f.name} (${f.path}, written ${new Date(f.mtimeMs).toISOString()}): read it before acting unless its full content is already in your context`

// The line that stands in for the marker's handoff.md when it is missing (decision 27).
/** @param {string} path @param {string | null} prevPath @returns {string} */
const missingLine = (path, prevPath) =>
  prevPath === null ? `handoff missing at ${path}` : `handoff missing at ${path}; previous snapshot: ${prevPath}`

// The rules' line, then the handoff's line (or, with no handoff file, `missingHandoff`, decision 27),
// joined by newlines and held to the budget. The no-handoff note when there is nothing to name.
/**
 * @param {InjectFile[]} files
 * @param {string} [missingHandoff]
 * @returns {string}
 */
export function buildInjection(files, missingHandoff) {
  const rules = files.find(f => f.name === 'session-rules.md')
  const handoff = files.find(f => f.name === 'handoff.md')
  /** @type {string[]} */
  const lines = []
  if (rules !== undefined) lines.push(pointerLine(rules))
  if (handoff !== undefined) lines.push(pointerLine(handoff))
  else if (missingHandoff !== undefined) lines.push(missingHandoff)
  if (lines.length === 0) return NO_HANDOFF_NOTE
  return cut(lines.join('\n'), INJECT_BUDGET_CHARS)
}

const HANDOFF_READY = /^HANDOFF-READY: (.+) \((\d+) lines\)$/

// Same rule as markers.ts isHandoffPath and the skill contract: absolute, no '..', .../auto-compact/handoff.md.
/** @param {string} path @returns {boolean} */
function isHandoffPath(path) {
  if (!path.startsWith('/')) return false
  const parts = path.split('/')
  if (parts.includes('..')) return false
  const n = parts.length
  return n >= 2 && parts[n - 1] === 'handoff.md' && parts[n - 2] === 'auto-compact'
}

/**
 * Path of the latest valid handoff named by a HANDOFF-READY marker in a JSONL transcript, or null.
 * @param {string} transcriptText
 * @returns {string | null}
 */
export function findHandoffPath(transcriptText) {
  /** @type {string | null} */
  let found = null
  for (const raw of transcriptText.split('\n')) {
    let row
    try {
      row = JSON.parse(raw)
    } catch {
      continue
    }
    if (row === null || typeof row !== 'object' || row.type !== 'assistant' || row.isSidechain === true) continue
    const content = row.message?.content
    if (!Array.isArray(content)) continue
    for (const item of content) {
      if (item === null || typeof item !== 'object' || item.type !== 'text' || typeof item.text !== 'string') continue
      // Same per-line rule as markers.ts parseMarkers: each line trimEnd()ed; lines inside a ``` fence
      // (closed at the start of each text item) and quoted lines (starting with '>') are skipped.
      let inFence = false
      for (const raw of item.text.split(/\r?\n/)) {
        const line = raw.trimEnd()
        if (line.startsWith('```')) {
          inFence = !inFence
          continue
        }
        if (inFence || line.startsWith('>')) continue
        const m = HANDOFF_READY.exec(line)
        if (m !== null && isHandoffPath(m[1])) found = m[1]
      }
    }
  }
  return found
}

/**
 * The no-handoff note with an error message after it, cut so the whole string stays within the budget.
 * @param {unknown} err
 * @returns {string}
 */
export function errorNote(err) {
  const message = err instanceof Error ? err.message : String(err)
  const prefix = `${NO_HANDOFF_NOTE} (`
  return `${prefix}${cut(message, Math.max(0, INJECT_BUDGET_CHARS - prefix.length - 1))})`
}

const NAMES = /** @type {const} */ (['session-rules.md', 'handoff.md'])

/**
 * The text to inject for one SessionStart hook input, or null when nothing should be added. Never throws.
 * Reads the transcript only; for each file, only whether it exists and its mtime.
 * @param {{ source: string, agent_id?: string, transcript_path: string }} input
 * @param {InjectIo} io
 * @returns {string | null}
 */
export function injectionFor(input, io) {
  try {
    if (input.source !== 'compact' || input.agent_id !== undefined) return null
    const handoffPath = findHandoffPath(io.readText(input.transcript_path))
    if (handoffPath === null) return NO_HANDOFF_NOTE
    const dir = handoffPath.slice(0, handoffPath.lastIndexOf('/'))
    /** @type {InjectFile[]} */
    const files = []
    for (const name of NAMES) {
      const path = `${dir}/${name}`
      try {
        if (!io.exists(path)) continue
        const file = { name, path, mtimeMs: io.mtimeMs(path) }
        pointerLine(file) // an mtime that is not a valid date counts as absent
        files.push(file)
      } catch {
        // Skipped, as an absent file is.
      }
    }
    if (files.some(f => f.name === 'handoff.md')) return buildInjection(files)
    // Decision 27: name the missing handoff, and its last rotated snapshot if one exists (not read).
    const prevPath = `${dir}/handoff.prev1.md`
    let prevExists = false
    try {
      prevExists = io.exists(prevPath) === true
    } catch {
      // A failed check counts as no snapshot.
    }
    return buildInjection(files, missingLine(handoffPath, prevExists ? prevPath : null))
  } catch (err) {
    return errorNote(err)
  }
}
