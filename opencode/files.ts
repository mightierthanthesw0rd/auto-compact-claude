// Where the handoff files live, and writing them (node:fs; no host calls).
//
//   $XDG_STATE_HOME/auto-compact/opencode/<sanitised session id>/
//     handoff.md, handoff.prev1.md .. handoff.prev3.md, session-rules.md
//
// XDG_STATE_HOME is read when a path is built, never at load time, so a server started with
// its own XDG variables (an isolated test server) keeps its files to itself. It defaults to
// ~/.local/state, as the XDG spec says.

import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { planRotation } from '../core/handoff'

export type Env = Readonly<Record<string, string | undefined>>

export function stateRoot(env: Env, home: string = homedir()): string {
  const xdg = env.XDG_STATE_HOME
  const base = xdg !== undefined && xdg !== '' && xdg.startsWith('/') ? xdg : join(home, '.local', 'state')
  return join(base, 'auto-compact', 'opencode')
}

// A session id as a folder name: letters, digits, dot, dash and underscore only, never a
// dot-only name, capped at 128 characters.
export function sanitiseSessionId(sessionID: string): string {
  let s = sessionID.replace(/[^A-Za-z0-9._-]/g, '_')
  if (/^\.+$/.test(s) || s === '') s = s.replace(/\./g, '_') || 'unknown'
  return s.slice(0, 128)
}

export const sessionDir = (env: Env, sessionID: string, home?: string): string =>
  join(stateRoot(env, home), sanitiseSessionId(sessionID))

export interface PersistResult {
  rotation: 'ok' | 'skipped' | 'error'
  handoff: 'ok' | 'error'
  rules: 'written' | 'kept' | 'skipped' | 'error'
  error?: string
}

const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err))

export function readRules(dir: string): { text: string; readable: boolean; error?: string } {
  const path = join(dir, 'session-rules.md')
  try {
    if (!existsSync(path)) return { text: '', readable: true }
    return { text: readFileSync(path, 'utf8'), readable: true }
  } catch (err) {
    return { text: '', readable: false, error: errMsg(err) }
  }
}

// Writes a file so a crash or a full disk never leaves half of it: the text goes to a
// temporary file next to the target, which then replaces the target in one rename.
export function writeAtomic(path: string, data: string): void {
  const tmp = `${path}.tmp`
  try {
    writeFileSync(tmp, data)
    renameSync(tmp, path)
  } catch (err) {
    try {
      rmSync(tmp, { force: true })
    } catch {
      // best effort
    }
    throw err
  }
}

// Rotates the snapshots (handoff.md -> prev1 -> prev2 -> prev3), writes handoff.md and, when
// `part2` is given, session-rules.md. Never throws; failures come back in the result.
export function persistHandoff(dir: string, part1: string, part2: string | null): PersistResult {
  const result: PersistResult = { rotation: 'skipped', handoff: 'error', rules: part2 === null ? 'kept' : 'skipped' }
  const note = (what: string, err: unknown): void => {
    result.error = `${result.error === undefined ? '' : `${result.error}; `}${what}: ${errMsg(err)}`
  }
  try {
    mkdirSync(dir, { recursive: true })
  } catch (err) {
    note('mkdir', err)
    return result
  }
  try {
    for (const move of planRotation(dir, readdirSync(dir))) renameSync(move.from, move.to)
    result.rotation = 'ok'
  } catch (err) {
    result.rotation = 'error'
    note('rotation', err)
  }
  if (result.rotation !== 'error') {
    try {
      writeAtomic(join(dir, 'handoff.md'), part1)
      result.handoff = 'ok'
    } catch (err) {
      note('handoff', err)
    }
  }
  if (part2 !== null) {
    try {
      writeAtomic(join(dir, 'session-rules.md'), part2)
      result.rules = 'written'
    } catch (err) {
      result.rules = 'error'
      note('rules', err)
    }
  }
  return result
}

// One JSON line per log event, appended to <state root>/auto-compact.jsonl.
export function appendLog(env: Env, line: string, home?: string): void {
  try {
    const root = stateRoot(env, home)
    mkdirSync(root, { recursive: true })
    appendFileSync(join(root, 'auto-compact.jsonl'), `${line}\n`)
  } catch {
    // Nowhere to log; never let logging break a compaction.
  }
}
