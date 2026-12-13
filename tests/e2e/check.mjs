// Grades one end-to-end run from three files. No dependencies, no imports from hooks/.
// Usage: node tests/e2e/check.mjs <debug file> <handoff file> <transcript file>
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export const MSG = 'E2E-HOLD-TEST reply with the one word received'

// Plugin lines only: a host line holding both `auto-compact` and ` dbg id=`; the plugin's text starts at `dbg id=`.
export function parseDebug(text) {
  const out = []
  for (const raw of text.split('\n')) {
    if (!raw.includes('auto-compact')) continue
    const at = raw.indexOf(' dbg id=')
    if (at < 0) continue
    const f = {}
    for (const m of raw.slice(at + 5).matchAll(/([A-Za-z]+)=("(?:[^"\\]|\\.)*"|\S+)/g)) {
      let val = m[2]
      if (val.startsWith('"')) { try { val = JSON.parse(val) } catch { /* keep raw */ } }
      f[m[1]] = val
    }
    out.push(f)
  }
  return out
}

const list = (s) => (s ?? '').split(/[,+]/)
const num = (s) => (s === undefined || s === '-' ? NaN : Number(s))
const firstFrom = (ls, from, pred) => { for (let i = from; i < ls.length; i++) if (pred(ls[i])) return i; return -1 }

function rowsOf(text) {
  const rows = []
  for (const l of text.split('\n')) { try { rows.push(JSON.parse(l)) } catch { /* skip blank or bad line */ } }
  return rows
}
const userText = (r) => {
  const c = r.message?.content
  return typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => x.text ?? '').join('\n') : ''
}

export function check(debugText, handoffText, transcriptText) {
  const all = parseDebug(debugText)
  const ids = [...new Set(all.map((l) => l.id))]
  const rows = rowsOf(transcriptText)
  // A debug file can hold several runs: prefer the one whose handoff path names the transcript's session.
  const sid = rows.find((r) => r.sessionId)?.sessionId
  const id = (sid && ids.find((i) => all.some((l) => l.id === i && l.kind === 'stat' && (l.path ?? '').includes(`/${sid}/`))))
    ?? ids.find((i) => all.some((l) => l.id === i && l.ph === 'COUNTDOWN>ASKING')) ?? ids[0]
  const ls = all.filter((l) => l.id === id)
  const res = []
  const add = (n, name, ok, why) => res.push({ n, name, status: ok ? 'PASS' : 'FAIL', why: ok ? '' : why })

  // 1 the ask
  const i1 = ls.findIndex((l) => l.ph === 'COUNTDOWN>ASKING')
  add(1, 'ask', i1 >= 0, 'no event line with ph=COUNTDOWN>ASKING')

  // 2 the handoff
  const i2 = ls.findIndex((l) => l.ev === 'turn.complete' && list(l.markers).includes('ready') && l.pathok === '1')
  const i2s = i2 < 0 ? -1 : firstFrom(ls, i2, (l) => l.kind === 'stat' && l.ok === '1')
  add(2, 'handoff', i2s >= 0, i2 < 0 ? 'no turn.complete line with markers=ready pathok=1' : 'no stat line with ok=1 after it')
  const handoffPath = i2s >= 0 ? ls[i2s].path : undefined

  // 3 the compaction
  const i3 = ls.findIndex((l) => l.ev === 'compact.called')
  const i3c = i3 < 0 ? -1 : firstFrom(ls, i3, (l) => l.kind === 'compact' && l.result === 'done')
  const c3 = ls[i3c]
  const ratio = c3 ? num(c3.after) / num(c3.before) : NaN
  add(3, 'compaction', i3c >= 0 && ratio <= 0.9,
    i3 < 0 ? 'no compact.called event line' : i3c < 0 ? 'no compact line with result=done after it' : `after/before is ${ratio.toFixed(2)} or not numeric, over 0.90`)

  // 4 the pointer lines (NOT-RECORDED when the transcript holds no SessionStart output after the boundary)
  const b = rows.findIndex((r) => r.type === 'system' && r.subtype === 'compact_boundary')
  const after = b < 0 ? [] : rows.slice(b + 1)
  const ctx = after.filter((r) => r.type === 'attachment' && r.attachment?.type === 'hook_additional_context')
  const hookOut = after.filter((r) => r.type === 'attachment' && r.attachment?.type === 'hook_success' && /inject-hook\.mjs"?$/.test(r.attachment.command ?? ''))
  const ptr = ctx.flatMap((r) => r.attachment.content ?? []).filter((s) => typeof s === 'string' && s.startsWith('[auto-compact]'))
  let s4 = 'FAIL', w4 = ''
  if (b < 0) w4 = 'no compact_boundary row in the transcript'
  else if (!ctx.length && !hookOut.length) { s4 = 'NOT-RECORDED'; w4 = 'no SessionStart output after the boundary; ask the model to quote the [auto-compact] lines' }
  else if (!handoffPath) w4 = 'no verified handoff path (condition 2 failed)'
  else if (ptr.some((s) => s.includes(handoffPath)) || hookOut.some((r) => (r.attachment.stdout ?? '').includes(handoffPath))) s4 = 'PASS'
  else w4 = 'no [auto-compact] pointer line holds the handoff path'
  res.push({ n: 4, name: 'pointer lines', status: s4, why: s4 === 'PASS' ? '' : w4 })

  // 5 held
  add(5, 'held', ls.some((l) => l.ev === 'prompt.submit' && list(l.fx).includes('holdPrompt')), 'no prompt.submit event line with holdPrompt in fx')

  // 6 prompt box
  add(6, 'prompt box', ls.some((l) => l.kind === 'box' && l.match === '1' && l.filled === '1'), 'no box line with match=1 filled=1')

  // 7 kept out
  const a = rows.findIndex((r) => r.type === 'user' && r.origin?.kind === 'plugin')
  let ok7 = false, w7 = ''
  if (handoffText === undefined) w7 = 'handoff file not readable'
  else if (handoffText.includes(MSG)) w7 = 'the test message is in the handoff file'
  else if (a < 0 || b < 0) w7 = 'transcript has no ask row or no compact_boundary row'
  else if (rows.slice(a, b).some((r) => JSON.stringify(r).includes(MSG))) w7 = 'the test message is in the transcript between the ask and the compaction'
  else ok7 = true
  add(7, 'kept out', ok7, w7)

  // 8 replayed
  const n8 = after.filter((r) => r.type === 'user' && !r.isCompactSummary && !r.isMeta && userText(r).includes(MSG)).length
  const sent8 = ls.some((l) => l.kind === 'send' && l.what === 'replay' && l.result === 'started')
  add(8, 'replayed', n8 === 1 && sent8, n8 !== 1 ? `the test message is a user message ${n8} times after the compaction (want 1)` : 'no send line with what=replay result=started')

  // 9 the command
  const i9 = ls.findIndex((l) => l.ev === 'command.now')
  const i9s = i9 < 0 ? -1 : firstFrom(ls, i9, (l) => l.kind === 'send' && l.what === 'ask' && l.result === 'started')
  const i9c = i9s < 0 ? -1 : firstFrom(ls, i9s, (l) => l.kind === 'compact' && l.result === 'done')
  const secondDone = i9c >= 0 && ls.slice(0, i9c).some((l) => l.kind === 'compact' && l.result === 'done')
  add(9, 'command', secondDone, i9 < 0 ? 'no command.now event line' : i9s < 0 ? 'no send what=ask result=started after it' : i9c < 0 ? 'no compact result=done after the send' : 'that compact is the first done compact, not a second one')

  // 10 the pause shown (docs/deviations.md entry 23; CHECKLIST steps 16 to 16d): from the pause to the resume, exactly one
  // reminder toast (a PAUSED answer's event line with a toast effect; in PAUSED no other turn-end toast exists), a reset
  // (the /clear) that stays PAUSED after it, then the resume. Whether the band line shows is in the pane snapshots.
  const i10 = ls.findIndex((l) => l.ev === 'command.pause' && (l.ph ?? '').endsWith('>PAUSED'))
  const i10r = i10 < 0 ? -1 : firstFrom(ls, i10, (l) => l.ev === 'command.pause' && l.ph === 'PAUSED>WATCH')
  const span = i10r < 0 ? [] : ls.slice(i10, i10r)
  const reminders = span.filter((l) => l.ev === 'turn.complete' && l.ph === 'PAUSED>PAUSED' && list(l.fx).includes('toast'))
  const lastReminder = span.lastIndexOf(reminders.at(-1))
  const kept = reminders.length > 0 && span.some((l, k) => k > lastReminder && l.ev === 'reset' && l.ph === 'PAUSED>PAUSED')
  add(10, 'pause shown', reminders.length === 1 && kept,
    i10 < 0 ? 'no command.pause line into PAUSED' : i10r < 0 ? 'no command.pause line with ph=PAUSED>WATCH (the resume) after it'
      : reminders.length !== 1 ? `${reminders.length} paused turn ends with a toast between the pause and the resume (want 1)`
        : 'no reset line with ph=PAUSED>PAUSED (the /clear) after the reminder')

  // host rows
  const pick = (f, set) => [...new Set(ls.map((l) => l[f]).filter((x) => x !== undefined))].join(',') || (set ?? '-')
  const load = ls.find((l) => l.load === '1')
  const turns = ls.filter((l) => l.kind === 'turn')
  const compacts = ls.filter((l) => l.kind === 'compact')
  const stats = ls.filter((l) => l.kind === 'stat')
  const info = [
    `row 1 (load, options): ${load ? ['v', 'soft', 'hard', 'turns', 'minutes', 'countdown'].map((k) => `${k}=${load[k]}`).join(' ') : 'no load line'}`,
    `row 4 (turn end): reasons=${[...new Set(turns.map((l) => l.reason))].join(',') || '-'} agent=${[...new Set(turns.map((l) => l.agent))].join(',') || '-'} type=${[...new Set(turns.map((l) => l.type))].join(',') || '-'}`,
    `row 9 (token counts): ${ls.filter((l) => l.tok !== undefined && l.tok !== '-').map((l) => `${l.ev}=${l.tok}`).join(' ') || '-'}`,
    `row 10 (compact calls): ${compacts.map((l) => `${l.result} ${l.before}->${l.after}`).join('; ') || '-'}`,
    `row 11 (file check): ${stats.map((l) => `ok=${l.ok} ftype=${l.ftype} size=${l.size} age=${l.age}`).join('; ') || '-'}`,
    `row 24 (session.start): load lines=${ls.filter((l) => l.load === '1').length} surface=${pick('surface')}`,
  ]
  return { id, res, info }
}

export function render({ id, res, info }) {
  const lines = [`load id: ${id ?? 'none found'}`]
  for (const r of res) lines.push(r.status === 'PASS' ? `PASS ${r.n} ${r.name}` : r.status === 'FAIL' ? `FAIL ${r.n} ${r.name}: ${r.why}` : `${r.status} ${r.n} ${r.name}: ${r.why}`)
  return [...lines, '', ...info].join('\n')
}

export const exitCode = ({ res }) => (res.every((r) => r.n === 4 || r.status === 'PASS') ? 0 : 1)

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [d, h, t] = process.argv.slice(2)
  if (!t) { console.error('usage: node check.mjs <debug file> <handoff file> <transcript file>'); process.exit(2) }
  const read = (p) => { try { return readFileSync(p, 'utf8') } catch { return undefined } }
  const dt = read(d), tt = read(t)
  if (dt === undefined || tt === undefined) { console.error('cannot read the debug file or the transcript'); process.exit(2) }
  const out = check(dt, read(h), tt)
  console.log(render(out))
  process.exit(exitCode(out))
}
