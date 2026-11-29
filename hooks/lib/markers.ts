export type Markers = {
  handoffReady?: { path: string; lines: number }
  notNow?: { reason: string }            // reason cut to 300 chars
  memoryWritten: { file: string; rule: string }[]
}

const HANDOFF_READY = /^HANDOFF-READY: (.+) \((\d+) lines\)$/
const NOT_NOW = /^NOT-NOW: (.+)$/
const MEMORY_WRITTEN = /^MEMORY-WRITTEN: (.+?): (.+)$/
const REASON_CAP = 300

// Reads the answer line by line. Lines inside a ``` fence and quoted lines (starting with '>') are skipped.
// The first HANDOFF-READY wins; a matched HANDOFF-READY leaves notNow undefined. The first NOT-NOW wins.
export function parseMarkers(answer: string): Markers {
  const out: Markers = { memoryWritten: [] }
  let inFence = false
  let notNowLine: string | undefined

  for (const raw of answer.split(/\r?\n/)) {
    const line = raw.trimEnd()
    if (line.startsWith('```')) {
      inFence = !inFence
      continue
    }
    if (inFence || line.startsWith('>')) continue

    const ready = HANDOFF_READY.exec(line)
    if (ready) {
      if (out.handoffReady === undefined) {
        out.handoffReady = { path: ready[1] ?? '', lines: parseInt(ready[2] ?? '', 10) }
      }
      continue
    }

    const memory = MEMORY_WRITTEN.exec(line)
    if (memory) {
      out.memoryWritten.push({ file: memory[1] ?? '', rule: memory[2] ?? '' })
      continue
    }

    const notNow = NOT_NOW.exec(line)
    if (notNow && notNowLine === undefined) {
      notNowLine = notNow[1]
    }
  }

  if (out.handoffReady === undefined && notNowLine !== undefined) {
    out.notNow = { reason: notNowLine.slice(0, REASON_CAP) }
  }
  return out
}

// Absolute path, no '..' segment, basename exactly 'handoff.md', parent directory exactly 'auto-compact'.
export function isHandoffPath(path: string): boolean {
  if (!path.startsWith('/')) return false
  const parts = path.split('/')
  if (parts.includes('..')) return false
  const n = parts.length
  return n >= 2 && parts[n - 1] === 'handoff.md' && parts[n - 2] === 'auto-compact'
}
