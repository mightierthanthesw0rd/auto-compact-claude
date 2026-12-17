import { atom, read, update } from 'claude-code'
import type { EngineInterface, FsStat, Register, SessionCompactResult, Timer } from 'claude-code'

import { buildAsk, buildCompactInstructions, buildWake } from './lib/ask'
import { PLUGIN_VERSION } from './lib/constants'
import { formatAdapterLine, formatEventLine, formatLoadLine } from './lib/debug-line'
import type { Config, Effect, Event, State } from './lib/reducer'
import { first60, initialState, normalizeConfig, pausedLine, reduce } from './lib/reducer'
import { keptAfterError, runEach } from './lib/run-each'

// The adapter: engine events in, reducer events out; reducer effects run through `$`.
// Every decision on the mod's state is the reducer's; this file only translates.
// The engine requires `$` to be passed only to functions declared at the top of this file,
// so the helpers below are top-level and the module's variables hold the one machine.

type Api = EngineInterface
type CompactOutcome = Extract<Event, { type: 'compact.result' }>['result']

const COMMANDS = { now: 'auto-compact:now', pause: 'auto-compact:pause' } as const
// This plugin's name as the host stamps it on the plugin's own prompts (`origin.name`; docs/host-facts.md row 5).
const PLUGIN_NAME = 'auto-compact'
const HOLD_REASON = 'held by auto-compact until the compaction finishes'
const MEMORY_PREFIX = '[auto-compact ▸ memory]'

const bannerAtom = atom({ plugin: 'auto-compact', key: 'banner' } as const, null)
const noticesAtom = atom({ plugin: 'auto-compact', key: 'memoryNotices' } as const, [])

let cfg: Config = normalizeConfig({})
let current: State = initialState()
let timers: Timer[] = []
// The folder of the last verified handoff, for the pointer line in the compact instructions (R13).
let handoffDir: string | null = null
// False after a session.start that says no person is at the prompt (-p, SDK). Then a hook runs only while a surface is
// attached (Claude Code Desktop); otherwise it passes through (docs/deviations.md entries 13 and 21).
let interactive = true
// Set while this plugin's /compact runs in a session that refuses `$.session.compact` (an SDK host such as Claude Code
// Desktop: entry 21); the session.compact hook stores the engine's result in it.
let viaCommand: { result?: SessionCompactResult } | null = null
// Four hex characters, new on each load: every debug line carries it (design item 11).
let loadId = '0000'

function dirname(path: string): string {
  const cut = path.lastIndexOf('/')
  if (cut > 0) return path.slice(0, cut)
  return cut === 0 ? '/' : '.'
}

// Whether someone can see the session: the REPL, or a run with a surface attached. Claude Code Desktop drives the
// session through the SDK, so session.start says not interactive there, but the app attaches its surface; a plain -p
// or SDK run has none (entry 21). Asked on each hook, since a surface attaches after start. Never throws.
async function active($: Api): Promise<boolean> {
  if (interactive) return true
  try {
    return (await $.session.surfaces()).length > 0
  } catch {
    return false
  }
}

// Never throws: it is also used outside a guard, and `String` throws on a null-prototype object.
function message(err: unknown): string {
  try {
    return err instanceof Error ? err.message : String(err)
  } catch {
    return 'unprintable'
  }
}

// One line to the host's debug log. A logging failure must never change behavior: swallowed, never `fail`.
// The line is built inside the guard (review M3), so a formatter that throws cannot skip what follows.
function debug($: Api, line: () => string): void {
  try {
    $.ui.log(line(), { to: 'debug' })
  } catch {
    // Nothing to do.
  }
}

// Reduce, store the result, run its effects; returns the effects (the command hooks read `reply`).
// `seen` gets the effects before any runs, so a caller learns them even if one then throws.
// The band's paused line is drawn from the stored state (docs/deviations.md entry 23), which no atom write
// follows, so a change to it asks the band to draw again.
// Review M4: once an effect throws, the rest are skipped except a replay (submitUser) or a restore
// after a Stop (restoreHeld, entry 24), whose texts the stored state no longer holds, and the wake
// (submitWake, entry 22), whose flag the stored state has cleared; then the first error goes to the
// caller's error path.
async function dispatch($: Api, event: Event, seen?: (effects: Effect[]) => void): Promise<Effect[]> {
  const before = current
  const r = reduce(current, event, cfg)
  current = r.state
  debug($, () => formatEventLine(loadId, before, event, r.state, r.effects))
  if (pausedLine(before) !== pausedLine(r.state)) {
    try {
      $.ui.invalidate('ui.render')
    } catch {
      // A redraw is not essential: it must not skip this event's effects (a replay, a wake), as in debug().
    }
  }
  seen?.(r.effects)
  await runEach(r.effects, effect => runEffect($, effect), keptAfterError)
  return r.effects
}

// Spec 8: an error is logged, then the reducer decides (toast, banner off, maybe pause). Never throws.
async function fail($: Api, err: unknown): Promise<void> {
  const text = message(err)
  try {
    $.ui.log(`auto-compact error: ${text}`)
    await dispatch($, { type: 'handler.error', message: text })
  } catch {
    // Nothing more can be reported; a hook must not throw.
  }
}

async function countdownDone($: Api): Promise<void> {
  try {
    await dispatch($, { type: 'countdown.done', nowMs: await $.clock.now() })
  } catch (err) {
    await fail($, err)
  }
}

// A rejection (a turn is running) is logged and becomes `{ rejected: true, message }`; the reducer
// retries at the next turn end, and the third in one run is a handler failure (R17).
// An SDK host refuses `$.session.compact` ("compaction here runs inside a turn (a /compact prompt)"), so there the
// plugin runs /compact itself, as if typed, and reads the outcome the session.compact hook saw (entry 21).
// Rejects when the command is refused, or when it ran but no compaction of the main conversation was seen.
async function compactViaCommand($: Api, instructions: string): Promise<SessionCompactResult> {
  const run: { result?: SessionCompactResult } = {}
  viaCommand = run
  try {
    const out = await $.command.run({ command: 'compact', args: instructions })
    if (run.result === undefined) throw new Error(`/compact ran but did not compact: ${out.text ?? 'no output'}`)
    return run.result
  } finally {
    viaCommand = null
  }
}

async function compactNow($: Api): Promise<void> {
  try {
    // extended hold (docs/deviations.md)
    await dispatch($, { type: 'compact.called' })
    let result: CompactOutcome
    try {
      const instructions = buildCompactInstructions(handoffDir ?? undefined)
      // The REPL compacts directly, as before; a session with no person at the prompt goes through /compact.
      const out = interactive ? await $.session.compact({ instructions }) : await compactViaCommand($, instructions)
      result =
        typeof out.skip === 'string' ? { skip: out.skip } : { tokensBefore: out.tokensBefore, tokensAfter: out.tokensAfter }
    } catch (err) {
      const text = message(err)
      result = { rejected: true, message: text }
    }
    debug($, () =>
      formatAdapterLine(
        loadId,
        'compact',
        'rejected' in result
          ? { result: 'rejected', before: null, after: null, why: result.message }
          : 'skip' in result
            ? { result: 'skip', before: null, after: null, why: result.skip }
            : { result: 'done', before: result.tokensBefore, after: result.tokensAfter },
      ),
    )
    await dispatch($, { type: 'compact.result', nowMs: await $.clock.now(), result })
  } catch (err) {
    await fail($, err)
  }
}

// A rejected stat (a missing file) is not ok, not an error. The reducer decides whether the file was
// written during this run from `mtimeMs` (docs/deviations.md entry 18); a stat without one sends none.
async function verifyHandoff($: Api, path: string): Promise<void> {
  let ok = false
  let stat: FsStat | undefined
  let statErr: unknown
  try {
    stat = await $.fs.stat(path)
    ok = stat.kind === 'file' && stat.size > 0
  } catch (err) {
    statErr = err
    ok = false
  }
  // One clock read, shared by the stat line's age and the dispatch.
  const nowMs = await $.clock.now()
  const fields =
    stat === undefined ? { err: message(statErr) } : { ftype: stat.kind, size: stat.size, age: nowMs - stat.mtimeMs }
  debug($, () => formatAdapterLine(loadId, 'stat', { path, ok, ...fields }))
  const mtimeMs: unknown = stat?.mtimeMs
  await dispatch($, {
    type: 'handoff.check',
    path,
    ok,
    nowMs,
    ...(typeof mtimeMs === 'number' && Number.isFinite(mtimeMs) ? { mtimeMs } : {}),
  })
}

function submitAsk($: Api, effect: Extract<Effect, { type: 'submitAsk' }>): void {
  const { type: _type, ...ask } = effect
  const text = buildAsk({ ...ask, softThreshold: cfg.softThreshold, hardThreshold: cfg.hardThreshold })
  // Not awaited: the ask's turn starts only once the session is idle. Deferred to a 0 ms timer of
  // its own because the host refuses `prompt.submit` made inside a `command.run` hook. Not kept in
  // `timers`: once the reducer has asked, the ask goes out, as an undeferred submit would.
  $.clock.after(0, () => send($, 'ask', { text }))
}

// The held prompts' replay (decision 35): Alden's own words (asUser), sent the same way as the ask
// (not awaited, deferred: a release can come from `command.run`, e.g. /auto-compact:pause).
function submitUser($: Api, text: string): void {
  $.clock.after(0, () => send($, 'replay', { text, asUser: true }))
}

// The wake after a run (docs/deviations.md entry 22): framed as this plugin's message, never asUser, so it carries
// none of the user's authority. Sent the same way as the ask and the replay, after them when they go out together.
// `id` names this wake to the reducer if the host refuses it (`wake.refused`); `missed` are the delivery lines it
// lists (entry 25).
function submitWake($: Api, id: number, missed: readonly string[]): void {
  $.clock.after(0, () => send($, 'wake', { text: buildWake(missed) }, id))
}

// A wake that failed (the submit rejected): the session may sit idle with a message unhandled, so the person is told.
function wakeNotSent($: Api, why: string): void {
  try {
    $.ui.toast(`Auto-compact: wake not sent: ${why}. A message that arrived during the handoff may still need handling.`)
  } catch {
    // The log line or the error path still reports it.
  }
}

// A failed replay must not lose Alden's text (ruling R21): it is put back in the prompt box (appended
// after any draft already there, or left alone if already present) and toasted with the outcome, before
// the error path runs.
// A refused submit resolves `{ drop: reason }` instead of rejecting (PromptSubmitResult, decision 53):
// the ask's drop is the reducer's to settle (`ask.dropped`); a replay's drop is only reported, as a
// rejection's toast is, but it is not a handler error (no state changes).
// The wake (entry 22): a refusal is the reducer's (`wake.refused` with the wake's id), which keeps it for one retry
// and gives up, with the toast and log line, on a second refusal. A rejection is a toast and then the error path,
// with no retry. Neither changes the prompt box (nobody typed the wake).
function send($: Api, what: 'ask' | 'replay' | 'wake', input: { text: string; asUser?: true }, wakeId = 0): void {
  const notDelivered = async (): Promise<void> => {
    const outcome = await putHeldInBox($, input.text)
    const toast =
      outcome === 'restored'
        ? 'Held message not delivered; put back in the prompt box.'
        : outcome === 'appended'
          ? 'Held message not delivered; added to the prompt box after your text.'
          : outcome === 'present'
            ? 'Held message not delivered; already in the prompt box.'
            : `Held message not delivered; could not restore: ${first60(input.text)}`
    try {
      $.ui.toast(toast)
    } catch {
      // The error path (or the log line) still reports it.
    }
  }
  const failed = async (err: unknown): Promise<void> => {
    debug($, () => formatAdapterLine(loadId, 'send', { what, result: 'failed', why: message(err) }))
    if (what === 'replay') await notDelivered()
    if (what === 'wake') wakeNotSent($, message(err))
    return fail($, err)
  }
  const refused = async (reason: string): Promise<void> => {
    debug($, () => formatAdapterLine(loadId, 'send', { what, result: 'refused', why: reason }))
    try {
      if (what === 'replay') {
        await notDelivered()
        $.ui.log(`auto-compact: held message not sent: ${reason}`)
        return
      }
      if (what === 'wake') {
        await dispatch($, { type: 'wake.refused', id: wakeId, reason })
        return
      }
      await dispatch($, { type: 'ask.dropped', reason, nowMs: await $.clock.now() })
    } catch (err) {
      await fail($, err)
    }
  }
  const started = async (): Promise<void> => {
    debug($, () => formatAdapterLine(loadId, 'send', { what, result: 'started' }))
    if (what !== 'wake') return
    try {
      // Entry 22: the episode is done; the reducer stops counting this wake as out or as a retry.
      await dispatch($, { type: 'wake.sent', id: wakeId })
    } catch (err) {
      await fail($, err)
    }
  }
  const settled = (out: { drop?: string | undefined }): Promise<void> =>
    typeof out.drop === 'string' ? refused(out.drop) : started()
  try {
    $.prompt.submit(input).then(settled, failed)
  } catch (err) {
    void failed(err)
  }
}

type RestoreOutcome = 'restored' | 'appended' | 'present' | 'failed'

// Review M2, entry 24: never lose an undelivered or Stop-restored held message. An empty box gets it
// directly (mode 'replace'); a box that already contains it is left alone so it is not doubled; a box
// holding other text gets it appended after a blank line (mode 'append') so Alden's draft is never
// replaced. Never throws: a failure is one log line, and message text stays out of debug and log lines.
async function putHeldInBox($: Api, text: string): Promise<RestoreOutcome> {
  let empty: boolean | undefined
  let present: boolean | undefined
  let filled: boolean | undefined
  try {
    const current = (await $.prompt.read()).text
    empty = current === ''
    if (empty) {
      filled = (await $.prompt.fill({ text, mode: 'replace' })).isFilled
    } else if (current.includes(text)) {
      present = true
    } else {
      filled = (await $.prompt.fill({ text: '\n\n' + text, mode: 'append' })).isFilled
    }
    debug($, () => formatAdapterLine(loadId, 'box', { what: 'restore', empty, present, filled }))
    if (present) return 'present'
    if (filled === true) return empty ? 'restored' : 'appended'
    return 'failed'
  } catch (err) {
    debug($, () => formatAdapterLine(loadId, 'box', { what: 'restore', empty, present, filled, err: message(err) }))
    try {
      $.ui.log(`auto-compact: held message not put back in the prompt box: ${message(err)}`)
    } catch {
      // Nothing more can be reported.
    }
    return 'failed'
  }
}

// Entry 24: a blocked turn ended stopped (aborted) while a compaction was rejected, with prompts held:
// after a Stop the host refuses even asUser submits ("the session was stopped and nobody has sent
// input since"), so the held text goes back in the prompt box (appended after any draft already there,
// or left alone if already present) instead of being sent, and one outcome-aware toast says what
// happened. Never throws; message text stays out of the debug and log lines.
async function restoreHeldAfterStop($: Api, text: string): Promise<void> {
  const outcome = await putHeldInBox($, text)
  const toast =
    outcome === 'restored'
      ? 'Auto-compact: not compacting (turn stopped); held message put back in the prompt box.'
      : outcome === 'appended'
        ? 'Auto-compact: not compacting (turn stopped); held message added to the prompt box after your text.'
        : outcome === 'present'
          ? 'Auto-compact: not compacting (turn stopped); held message is already in the prompt box.'
          : `Auto-compact: not compacting (turn stopped); could not restore held message: ${first60(text)}`
  try {
    $.ui.toast(toast)
  } catch {
    // The debug and log lines still report it.
  }
}

// Decision 38: a dropped prompt's text can stay in (or be put back into) the prompt box, and would
// then go out twice. Once the drop has been processed, the box is emptied if it still holds exactly
// the held text; anything else there is Alden's and is left alone. Deferred to a 0 ms timer so the
// check runs after the hook has answered `{ drop }` (a fill inside the hook could be undone by the
// engine putting the draft back), not awaited, and not kept in `timers` (no reducer state involved).
function clearHeldLater($: Api, text: string): void {
  $.clock.after(0, () => void clearHeld($, text))
}

// Cosmetic: a failure is one log line, never the error path; `isFilled: false` is ignored.
async function clearHeld($: Api, text: string): Promise<void> {
  let match: boolean | undefined
  let filled: boolean | undefined
  try {
    const box = await $.prompt.read()
    match = box.text === text
    if (box.text === text) filled = (await $.prompt.fill({ text: '', mode: 'replace' })).isFilled
    debug($, () => formatAdapterLine(loadId, 'box', { match, filled }))
  } catch (err) {
    debug($, () => formatAdapterLine(loadId, 'box', { match, filled, err: message(err) }))
    try {
      $.ui.log(`auto-compact: prompt box not emptied after a hold: ${message(err)}`)
    } catch {
      // Nothing more can be reported.
    }
  }
}

// Decision 35, extended hold (docs/deviations.md): the reducer decides whether a prompt is held (over the ask turn, or in the wait before the compact call); true when it was (the hook then drops it).
// Entry 25: the delivery's origin goes to the reducer with the prompt, so a consumed delivery's line can name
// its sender (a plugin's name, a channel's server); the engine attests the origin, the reducer never guesses it.
async function screenPrompt(
  $: Api,
  e: { text: string; turnId?: string; origin: { kind: string; name?: string; server?: string }; command?: unknown; attachments?: readonly unknown[]; isMeta?: true },
): Promise<boolean> {
  let held = false
  // Entry 25: an empty or whitespace-only name is a missing one, so it is left off the origin (describeDelivery
  // then names the line by the generic wording, not by a bare `Plugin: "..."`).
  const rawName = e.origin.kind === 'plugin' ? e.origin.name : e.origin.kind === 'channel' ? e.origin.server : undefined
  const originName = rawName?.trim()
  try {
    await dispatch(
      $,
      {
        type: 'prompt.submit',
        text: e.text,
        ...(e.turnId === undefined ? {} : { turnId: e.turnId }),
        fromComposer: e.origin.kind === 'composer',
        isCommand: e.command !== undefined,
        hasAttachments: (e.attachments?.length ?? 0) > 0,
        isMeta: e.isMeta === true,
        // The wake after a run (entry 22): this plugin's own prompts (ask, replay, wake) are never a delivery.
        fromSelf: e.origin.kind === 'plugin' && e.origin.name === PLUGIN_NAME,
        origin: originName === undefined || originName === '' ? { kind: e.origin.kind } : { kind: e.origin.kind, name: originName },
      },
      effects => {
        held = effects.some(x => x.type === 'holdPrompt')
      },
    )
  } catch (err) {
    await fail($, err)
  }
  return held
}

async function runEffect($: Api, effect: Effect): Promise<void> {
  switch (effect.type) {
    case 'banner':
      await update($, bannerAtom, () => effect.text)
      return
    case 'memoryBand':
      await update($, noticesAtom, () => effect.notices)
      return
    case 'startCountdown': {
      const setid = loadId
      debug($, () => formatAdapterLine(loadId, 'timer', { what: 'countdown', at: 'set', ms: effect.ms }))
      timers.push(
        $.clock.after(effect.ms, () => {
          debug($, () => formatAdapterLine(loadId, 'timer', { what: 'countdown', at: 'fired', setid }))
          void countdownDone($)
        }),
      )
      return
    }
    case 'scheduleCompact': {
      const setid = loadId
      debug($, () => formatAdapterLine(loadId, 'timer', { what: 'compact', at: 'set', ms: effect.delayMs }))
      timers.push(
        $.clock.after(effect.delayMs, () => {
          debug($, () => formatAdapterLine(loadId, 'timer', { what: 'compact', at: 'fired', setid }))
          void compactNow($)
        }),
      )
      return
    }
    case 'cancelTimers':
      for (const timer of timers) timer.cancel()
      timers = []
      return
    case 'submitAsk':
      submitAsk($, effect)
      return
    case 'verifyHandoff':
      await verifyHandoff($, effect.path)
      return
    case 'rememberHandoff':
      handoffDir = dirname(effect.path)
      return
    case 'toast':
      $.ui.toast(effect.text)
      return
    case 'log':
      $.ui.log(effect.text)
      return
    case 'memoryNotice': {
      // The permanent record (spec 4.15): always both.
      const text = `${MEMORY_PREFIX} ${effect.file}: ${effect.rule}`
      $.ui.log(text)
      $.ui.toast(text)
      return
    }
    case 'submitUser':
      submitUser($, effect.text)
      return
    case 'restoreHeld':
      // Entry 24: after a Stop the host refuses even asUser submits, so the held text goes back in the
      // prompt box. Awaited inline, so the box is filled before a later wake's 0 ms timer is set.
      await restoreHeldAfterStop($, effect.text)
      return
    case 'submitWake':
      submitWake($, effect.id, effect.missed)
      return
    case 'holdPrompt':
    case 'reply':
      return
  }
}

function replyOf(effects: Effect[]): { text: string } {
  const found = effects.find((x): x is Extract<Effect, { type: 'reply' }> => x.type === 'reply')
  return { text: found?.text ?? '' }
}

async function runNow($: Api, args: string): Promise<{ text: string }> {
  try {
    const usage = await $.session.usage()
    const focus = args.trim()
    const effects = await dispatch($, {
      type: 'command.now',
      nowMs: await $.clock.now(),
      tokens: usage.context.tokens,
      ...(focus === '' ? {} : { focus }),
    })
    return replyOf(effects)
  } catch (err) {
    await fail($, err)
    return { text: '' }
  }
}

async function runPause($: Api): Promise<{ text: string }> {
  try {
    return replyOf(await dispatch($, { type: 'command.pause' }))
  } catch (err) {
    await fail($, err)
    return { text: '' }
  }
}

export const register: Register = (on, options) => {
  cfg = normalizeConfig(options ?? {})
  current = initialState()
  timers = []
  handoffDir = null
  interactive = true
  loadId = Math.random().toString(16).slice(2, 6).padEnd(4, '0')

  // Fires before the first prompt, and again on each fresh load of the module.
  // The load line is written here because `register` has no `$`; written in every session, interactive or not.
  on('session.start', ($, e, next) => {
    interactive = e.isInteractive
    debug($, () => formatLoadLine(loadId, PLUGIN_VERSION, e.surface ?? undefined, cfg))
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    if (!(await active($))) return next(e)
    const answer: unknown = e.answer
    debug($, () =>
      formatAdapterLine(loadId, 'turn', {
        reason: e.reason,
        agent: e.agentId !== undefined,
        type: typeof answer,
        len: typeof answer === 'string' ? answer.length : null,
      }),
    )
    try {
      const usage = await $.session.usage()
      await dispatch($, {
        type: 'turn.complete',
        nowMs: await $.clock.now(),
        isMainAgent: e.agentId === undefined,
        reason: e.reason,
        tokens: usage.context.tokens,
        answer: e.answer,
      })
    } catch (err) {
      await fail($, err)
    }
    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    if (!(await active($))) return next(e)
    try {
      await dispatch($, {
        type: 'turn.start',
        isMainAgent: e.agentId === undefined,
        text: e.text,
        turnId: e.turnId,
        nowMs: await $.clock.now(),
      })
    } catch (err) {
      await fail($, err)
    }
    return next(e)
  })

  // Decision 35, extended hold (docs/deviations.md): a prompt typed over the ask turn or in the wait before the compact call is held
  // (dropped here, replayed when the run ends).
  // Decision 38: the held text is then taken out of the prompt box if it is still there.
  on('prompt.submit', async ($, e, next) => {
    if (!(await active($))) return next(e)
    if (await screenPrompt($, e)) {
      clearHeldLater($, e.text)
      return { drop: HOLD_REASON }
    }
    return next(e)
  })

  // Observes a compaction of the main conversation while this plugin's /compact runs (compactViaCommand); changes nothing.
  on('session.compact', async (_$, e, next) => {
    const r = await next(e)
    if (viaCommand !== null && e.agentId === undefined && e.trigger !== 'precompute') viaCommand.result = r
    return r
  })

  on('session.end', async ($, e, next) => {
    if (!(await active($))) return next(e)
    try {
      // After a /clear or a resume the process goes on under another session: start fresh.
      if (e.reason === 'clear' || e.reason === 'resume') {
        handoffDir = null
        await dispatch($, { type: 'reset' })
      }
    } catch (err) {
      await fail($, err)
    }
    return next(e)
  })

  on('command.run', { command: COMMANDS.now }, async ($, e, next) => ((await active($)) ? runNow($, e.args) : next(e)))
  on('command.run', { command: COMMANDS.pause }, async ($, e, next) => ((await active($)) ? runPause($) : next(e)))

  // The band above the prompt: the banner, the paused line, then one row per memory notice (spec 4.15, route b).
  // The paused line comes from the machine's state in this module, not from an atom: the host clears `$.state`
  // on /clear while the pause, which lives here, goes on (docs/deviations.md entry 23). After a reload the
  // machine starts afresh, so a pause and its line are gone together; the load draws the band again.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (!(await active($))) return next(e)
    const banner = await read($, bannerAtom)
    const notices = await read($, noticesAtom)
    const paused = pausedLine(current)
    if (e.props.hasSurvey || (banner === null && paused === null && notices.length === 0)) return next(e)

    const { Box, Text } = $.ui.resolve(e)
    const rows: unknown[] = []
    if (banner !== null) rows.push(h(Text, { color: 'warning' }, banner))
    if (paused !== null) rows.push(h(Text, { color: 'warning' }, paused))
    for (const n of notices) rows.push(h(Text, { color: 'success' }, `Memory written: ${n.file}: ${n.rule}`))
    // The host types `h` as RenderNode | null | undefined; only an element tree is a valid render result.
    const band = h(Box, { flexDirection: 'column' }, ...rows)
    return band !== null && typeof band === 'object' ? band : next(e)
  })
}
