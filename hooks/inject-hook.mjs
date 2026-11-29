// SessionStart command hook (matcher "compact"): after a compaction, point the model at the
// session's rules and handoff, one line each (spec 4.14, decisions 21 and 37). Reads the hook input
// from stdin, prints one JSON line with `additionalContext`, and always exits 0.
import { readFileSync, statSync } from 'node:fs'

import { errorNote, injectionFor } from './lib/inject-format.mjs'

const io = {
  readText: path => readFileSync(path, 'utf8'),
  exists: path => {
    try {
      return statSync(path).isFile()
    } catch {
      return false
    }
  },
  mtimeMs: path => statSync(path).mtimeMs,
}

const output = text => JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: text } })

function main() {
  try {
    const input = JSON.parse(readFileSync(0, 'utf8'))
    const text = injectionFor(input, io)
    if (typeof text === 'string') process.stdout.write(`${output(text)}\n`)
  } catch (err) {
    process.stdout.write(`${output(errorNote(err))}\n`)
  }
  process.exitCode = 0
}

// Run unconditionally: nothing imports this file, and a path check fails under a symlink or the /tmp alias.
main()
