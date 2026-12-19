// Tests for the fixes made after the two reviews of the OpenCode adapter: lost and stuck
// compactions, the handoff after a cancel, clashes with other compactions and prompts, scope
// changes, and the smaller corrections. The fake host replays the event order seen live (see
// tests/opencode-fake.ts).

import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { RULES_ENTRY_KEY } from '../opencode/plugin'
import type { PluginHandle } from '../opencode/plugin'
import { DIR, GOOD_REPLY, MODEL, assistantMsg, compactionMsg, makeFake, settle, sleep, toolPart, usage, userMsg } from './opencode-fake'
import type { Fake } from './opencode-fake'

const SESSION = 's1'
const open: Fake[] = []

async function boot(
  options: Record<string, unknown> = {},
  version = '2.6.4',
  extra: { directory?: string; deps?: Partial<Fake['deps']> } = {},
): Promise<{ f: Fake; h: PluginHandle }> {
  const f = makeFake(options, { version, directory: extra.directory })
  Object.assign(f.deps, extra.deps ?? {})
  open.push(f)
  f.addSession(SESSION)
  const h = await f.start()
  await settle()
  return { f, h }
}
afterEach(async () => {
  for (const f of open.splice(0)) await f.stop()
})

const HARD = 205_000
const SOFT = 160_000
const SAFE = async (): Promise<string> => 'SAFE'
const setCtx = (f: Fake, input: number, id = SESSION): void => {
  f.messages.set(id, [userMsg('go'), assistantMsg(usage(input, 100))])
}
const dirOf = (f: Fake, id = SESSION): string => join(f.stateRoot, 'auto-compact', 'opencode', id)
const failed = (f: Fake, data: Record<string, unknown> = {}): void =>
  f.push({ type: 'session.compaction.failed', data: { sessionID: SESSION, reason: 'manual', error: { message: 'model down' }, ...data } })

describe('lost and stuck compactions', () => {
  test('one rule for "is this ours?": a failed event with no id counts when we have a request out', async () => {
    const { f, h } = await boot()
    setCtx(f, HARD)
    await f.fireStep(SESSION)
    expect(h.state(SESSION)?.pending).toBe(true)
    failed(f) // no inputID
    await settle()
    expect(h.state(SESSION)?.pending).toBe(false)
    expect(h.state(SESSION)?.trigger.consecutiveFailures).toBe(1)
    expect(h.state(SESSION)?.trigger.phase).toBe('idle')
    expect(f.logOf('compaction.failed')[0]).toMatchObject({ own: true })
  })

  test('a failed event naming another compaction is not ours, whatever we have out', async () => {
    const { f, h } = await boot()
    setCtx(f, HARD)
    await f.fireStep(SESSION)
    failed(f, { inputID: 'someone_elses' })
    await settle()
    expect(f.logOf('compaction.failed')[0]).toMatchObject({ own: false })
    expect(h.state(SESSION)?.pending).toBe(true)
    expect(h.state(SESSION)?.trigger.consecutiveFailures).toBe(0)
  })

  test('started, ended and failed agree: an event with no id is ours exactly when a request is outstanding', async () => {
    const { f } = await boot()
    f.push({ type: 'session.compaction.started', data: { sessionID: SESSION, reason: 'manual' } })
    await settle()
    expect(f.logOf('compaction.started')[0]).toMatchObject({ own: false }) // nothing requested
    f.push({ type: 'session.compaction.ended', data: { sessionID: SESSION, reason: 'manual', text: 'x' } })
    await settle()
    expect(f.logOf('compaction.ended')[0]).toMatchObject({ own: false })
    await f.fireModelRequest(SESSION, 'primary')
    setCtx(f, HARD)
    f.messages.set(SESSION, [compactionMsg(), assistantMsg(usage(20_000, 100))])
    await f.fireStep(SESSION) // the loop guard's baseline
    f.messages.set(SESSION, [compactionMsg(), assistantMsg(usage(HARD + 60_000, 100))])
    await f.fireStep(SESSION)
    expect(f.calls.compact.length).toBe(1)
    f.push({ type: 'session.compaction.started', data: { sessionID: SESSION, reason: 'manual' } })
    await settle()
    expect(f.logOf('compaction.started')[1]).toMatchObject({ own: true })
    f.push({ type: 'session.compaction.ended', data: { sessionID: SESSION, reason: 'manual', text: 'x' } })
    await settle()
    expect(f.logOf('compaction.ended')[1]).toMatchObject({ own: true })
  })

  test('a stuck compaction counts as a failed attempt; three of them pause the session with the OpenCode command named', async () => {
    const { f, h } = await boot()
    setCtx(f, HARD)
    for (let i = 0; i < 3; i++) {
      await f.fireStep(SESSION) // asks for a compaction; no event ever comes back
      expect(h.state(SESSION)?.pending).toBe(true)
      f.advance(11 * 60_000)
    }
    expect(f.calls.compact.length).toBe(3)
    expect(h.state(SESSION)?.trigger.consecutiveFailures).toBe(2)
    await f.fireStep(SESSION) // the third stuck one is given up on here
    expect(h.state(SESSION)?.trigger.consecutiveFailures).toBe(3)
    expect(h.state(SESSION)?.trigger.paused).toBe(true)
    expect(h.state(SESSION)?.trigger.pauseReason).toBe('failures')
    expect(f.calls.synthetic.at(-1)?.description).toBe('auto-compact: paused after 3 compaction failures (/auto-compact-pause to resume)')
    expect(f.logOf('compact.stuck').length).toBe(3)
    await f.fireStep(SESSION)
    expect(f.calls.compact.length).toBe(3) // paused
  })

  test('a late failure for an abandoned (stuck) compaction is not pinned on the retry', async () => {
    const { f, h } = await boot()
    setCtx(f, HARD)
    await f.fireStep(SESSION) // inbox_1
    f.push({ type: 'session.compaction.started', data: { sessionID: SESSION, reason: 'manual', inputID: 'inbox_1' } })
    await settle()
    f.advance(11 * 60_000)
    await f.fireStep(SESSION) // given up on (failure 1), then asks again: inbox_2
    expect(f.calls.compact.length).toBe(2)
    expect(h.state(SESSION)?.trigger.consecutiveFailures).toBe(1)
    expect(h.state(SESSION)?.ownIds.has('inbox_1')).toBe(false)
    failed(f, { inputID: 'inbox_1' }) // the late news about the first one
    await settle()
    expect(f.logOf('compaction.failed').at(-1)).toMatchObject({ own: false })
    expect(h.state(SESSION)?.trigger.consecutiveFailures).toBe(1)
    expect(h.state(SESSION)?.trigger.phase).toBe('compacting')
    expect(h.state(SESSION)?.pending).toBe(true)
  })

  test('a compaction that is merely slow is not given up on early', async () => {
    const { f, h } = await boot()
    setCtx(f, HARD)
    await f.fireStep(SESSION)
    f.advance(5 * 60_000)
    await f.fireStep(SESSION)
    expect(f.logOf('compact.stuck').length).toBe(0)
    expect(h.state(SESSION)?.trigger.consecutiveFailures).toBe(0)
    expect(f.calls.compact.length).toBe(1)
  })

  test('the pending flag cannot disable the checks forever: with the session idle it expires, with a warning', async () => {
    const { f, h } = await boot()
    setCtx(f, HARD)
    await f.fireStep(SESSION)
    f.push({ type: 'session.compaction.started', data: { sessionID: SESSION, reason: 'manual', inputID: 'inbox_1' } })
    f.push({ type: 'session.compaction.ended', data: { sessionID: SESSION, reason: 'manual', text: 'sum' } })
    await settle()
    expect(h.state(SESSION)?.pending).toBe(true) // waiting for a primary model request that never comes
    await f.fireStep(SESSION)
    expect(f.logOf('hard.skip').at(-1)).toMatchObject({ why: 'pending' })
    f.advance(3 * 60_000)
    f.messages.set(SESSION, [compactionMsg(), assistantMsg(usage(30_000, 100))])
    await f.fireStep(SESSION)
    expect(f.logOf('pending.expired').length).toBe(1)
    expect(f.warnings.some((w) => w.includes('pending.expired'))).toBe(true)
    expect(h.state(SESSION)?.pending).toBe(false)
    expect(f.logOf('trigger.loop-guard').at(-1)).toMatchObject({ action: 'baseline', tokens: 30_100 }) // checks run again
  })

  test('a new prompt ends the hold-over after a compaction, so a quiet session is not warned about', async () => {
    const { f, h } = await boot()
    f.generateReply = SAFE
    setCtx(f, SOFT)
    await f.fireIdle(SESSION) // a compaction queued from idle
    f.push({ type: 'session.compaction.started', data: { sessionID: SESSION, reason: 'manual', inputID: 'inbox_1' } })
    f.push({ type: 'session.compaction.ended', data: { sessionID: SESSION, reason: 'manual', text: 'sum' } })
    await settle()
    expect(h.state(SESSION)?.pending).toBe(true)
    await f.hooks.get('prompt')!({ sessionID: SESSION })
    expect(h.state(SESSION)?.pending).toBe(false)
    expect(f.logOf('pending.expired').length).toBe(0)
  })

  test('the event stream ending is logged and listened to again', async () => {
    const { f } = await boot()
    expect(f.calls.subscribe.length).toBe(1)
    f.endStream()
    await sleep(40)
    expect(f.calls.subscribe.length).toBe(2)
    expect(f.logOf('event-stream.end').length).toBe(1)
    expect(f.warnings.some((w) => w.includes('event-stream.end'))).toBe(true)
    // events on the new subscription are handled
    setCtx(f, HARD)
    await f.stepEnded(SESSION)
    expect(f.calls.compact.length).toBe(1)
  })

  test('a stream that ends cleanly with no events keeps all seven event types on every reconnect', async () => {
    const { f } = await boot()
    for (let i = 0; i < 3; i++) {
      f.endStream()
      await sleep(40)
    }
    expect(f.calls.subscribe.length).toBeGreaterThanOrEqual(4)
    for (const types of f.calls.subscribe) expect(types.length).toBe(7)
    expect(f.logOf('event-stream.fallback').length).toBe(0)
    // the later types still work after the reconnects
    f.addSession('mover', { location: { directory: '/elsewhere' } })
    await f.stepEnded('mover')
    f.sessions.set('mover', { id: 'mover', model: MODEL, location: { directory: DIR } })
    f.push({ type: 'session.moved', data: { sessionID: 'mover', location: { directory: DIR }, projectID: 'p' } })
    await settle()
    setCtx(f, HARD, 'mover')
    await f.stepEnded('mover')
    expect(f.calls.compact).toEqual([{ sessionID: 'mover', delivery: 'steer' }])
  })

  test('the event stream throwing is logged and listened to again; the wait grows but stops at cleanup', async () => {
    const { f, h } = await boot()
    f.failStream(new Error('bus restarted'))
    await sleep(40)
    expect(f.logOf('event-stream.error')[0]).toMatchObject({ error: 'bus restarted' })
    expect(f.calls.subscribe.length).toBeGreaterThanOrEqual(2)
    // one transient error before any event is not a reason to give up the later event types
    for (const types of f.calls.subscribe) expect(types.length).toBe(7)
    expect(f.logOf('event-stream.fallback').length).toBe(0)
    await h.cleanup()
    const n = f.calls.subscribe.length
    await sleep(60)
    expect(f.calls.subscribe.length).toBe(n) // no listening after cleanup
  })

  test('a host that does not know the later event types still gets the base ones', async () => {
    const { f } = await (async () => {
      const f = makeFake({}, { version: '2.5.1' })
      open.push(f)
      f.addSession(SESSION)
      f.rejectEventType = (t) => t === 'session.execution.interrupted' || t === 'session.moved' || t === 'session.deleted'
      await f.start()
      await sleep(150)
      return { f }
    })()
    // three subscriptions with the full list throw, then the base list is used
    expect(f.calls.subscribe.map((t) => t.length)).toEqual([7, 7, 7, 4])
    expect(f.calls.subscribe[3]).toEqual(['session.step.ended', 'session.compaction.started', 'session.compaction.ended', 'session.compaction.failed'])
    expect(f.logOf('event-stream.fallback').length).toBe(1)
    setCtx(f, HARD)
    await f.stepEnded(SESSION)
    expect(f.calls.compact.length).toBe(1)
  })

  test('the fallback is not permanent: after a base-list connection worked, the full list is tried again', async () => {
    const f = makeFake({}, { version: '2.5.1' })
    open.push(f)
    f.addSession(SESSION)
    f.rejectEventType = (t) => t === 'session.moved'
    await f.start()
    await sleep(150)
    expect(f.calls.subscribe.at(-1)!.length).toBe(4)
    f.rejectEventType = null // the host is fixed
    f.endStream()
    await sleep(60)
    expect(f.logOf('event-stream.retry-full').length).toBe(1)
    expect(f.calls.subscribe.at(-1)!.length).toBe(7)
    setCtx(f, HARD)
    await f.stepEnded(SESSION)
    expect(f.calls.compact.length).toBe(1)
  })
})

describe('the loop-guard baseline on the hard path', () => {
  test('is the prompt size without the tool output that followed it', async () => {
    const { f, h } = await boot()
    setCtx(f, HARD)
    await f.fireStep(SESSION)
    await f.replayCompaction(SESSION, { inputID: 'inbox_1', refireMessages: [compactionMsg()] })
    await f.fireModelRequest(SESSION, 'primary')
    // The first step after the compaction ran a tool with a huge result: measured 20,100 + 190,000 estimated.
    f.messages.set(SESSION, [compactionMsg(), assistantMsg(usage(20_000, 100), [toolPart('c1', 'read', 'x'.repeat(570_000))])])
    await f.fireStep(SESSION)
    expect(f.logOf('trigger.loop-guard').at(-1)).toMatchObject({ action: 'baseline', tokens: 20_100, baseline: 20_100 })
    expect(h.state(SESSION)?.trigger.loopGuard.baseline).toBe(20_100)
    expect(f.calls.compact.length).toBe(1)
    // The next step still sits at the hard threshold: 190,000 past the baseline, so it compacts.
    await f.fireStep(SESSION)
    expect(f.calls.compact.length).toBe(2)
  })
})

describe('the loop-guard baseline on the soft (idle) path', () => {
  test('is the prompt size without trailing tool output, as on the hard path', async () => {
    const { f, h } = await boot()
    f.generateReply = SAFE
    setCtx(f, HARD)
    await f.fireStep(SESSION)
    await f.replayCompaction(SESSION, { inputID: 'inbox_1', refireMessages: [compactionMsg()] })
    await f.fireModelRequest(SESSION, 'primary')
    f.messages.set(SESSION, [compactionMsg(), assistantMsg(usage(20_000, 100), [toolPart('c1', 'read', 'x'.repeat(570_000))])])
    await f.fireIdle(SESSION, { replayStepEnded: false })
    expect(f.logOf('trigger.loop-guard').at(-1)).toMatchObject({ action: 'baseline', tokens: 20_100, baseline: 20_100 })
    expect(h.state(SESSION)?.trigger.loopGuard.baseline).toBe(20_100)
  })
})

describe('pending flag and busy flag', () => {
  test("after a compaction ends, the hook's re-fire with a stale context cannot set a wrong loop-guard baseline", async () => {
    const { f, h } = await boot()
    setCtx(f, HARD)
    await f.fireStep(SESSION)
    // the re-fire reads the OLD context (probe run 2): usage from before the compaction
    await f.replayCompaction(SESSION, { inputID: 'inbox_1', refireMessages: [userMsg('go'), assistantMsg(usage(HARD, 100))] })
    expect(f.logOf('trigger.loop-guard').length).toBe(0)
    await f.fireModelRequest(SESSION, 'primary')
    f.messages.set(SESSION, [compactionMsg(), assistantMsg(usage(20_000, 100))])
    await f.fireStep(SESSION)
    expect(h.state(SESSION)?.trigger.loopGuard.baseline).toBe(20_100)
  })

  test("the same holds after the user's own /compact: a stale re-fire cannot set the baseline", async () => {
    const { f, h } = await boot()
    setCtx(f, HARD)
    await f.replayCompaction(SESSION, { inputID: 'user_1', refireMessages: [userMsg('go'), assistantMsg(usage(HARD, 100))] })
    expect(f.logOf('trigger.loop-guard').length).toBe(0)
    expect(f.calls.compact.length).toBe(0)
    await f.fireModelRequest(SESSION, 'primary')
    f.messages.set(SESSION, [compactionMsg(), assistantMsg(usage(20_000, 100))])
    await f.fireStep(SESSION)
    expect(h.state(SESSION)?.trigger.loopGuard.baseline).toBe(20_100)
  })

  test('compaction.ended that arrives after the primary request already ran does not raise pending again (our compaction)', async () => {
    const { f, h } = await boot()
    setCtx(f, HARD)
    await f.fireStep(SESSION)
    f.push({ type: 'session.compaction.started', data: { sessionID: SESSION, reason: 'manual', inputID: 'inbox_1' } })
    await settle()
    await f.fireStep(SESSION) // the hook re-fire, held by pending
    await f.fireModelRequest(SESSION, 'primary') // clears pending
    expect(h.state(SESSION)?.pending).toBe(false)
    f.push({ type: 'session.compaction.ended', data: { sessionID: SESSION, reason: 'manual', text: 'sum' } }) // the late event
    await settle()
    expect(h.state(SESSION)?.pending).toBe(false)
    // so the first step after the compaction can set the loop-guard baseline
    f.messages.set(SESSION, [compactionMsg(), assistantMsg(usage(20_000, 100))])
    await f.fireStep(SESSION)
    expect(h.state(SESSION)?.trigger.loopGuard.baseline).toBe(20_100)
  })

  test("the same for the user's /compact, whose re-fire was held by the busy mark", async () => {
    const { f, h } = await boot()
    setCtx(f, HARD)
    f.push({ type: 'session.compaction.started', data: { sessionID: SESSION, reason: 'manual', inputID: 'user_1' } })
    await settle()
    await f.fireStep(SESSION) // held: compaction running
    expect(f.calls.compact.length).toBe(0)
    await f.fireModelRequest(SESSION, 'primary')
    f.push({ type: 'session.compaction.ended', data: { sessionID: SESSION, reason: 'manual', text: 'sum' } })
    await settle()
    expect(h.state(SESSION)?.pending).toBe(false)
    expect(h.state(SESSION)?.compactionRunning).toBe(false)
  })

  test('the other order (ended before the primary request, as seen live) still holds the flag until the request', async () => {
    const { f, h } = await boot()
    setCtx(f, HARD)
    await f.fireStep(SESSION)
    f.push({ type: 'session.compaction.started', data: { sessionID: SESSION, reason: 'manual', inputID: 'inbox_1' } })
    f.push({ type: 'session.compaction.ended', data: { sessionID: SESSION, reason: 'manual', text: 'sum' } })
    await settle()
    expect(h.state(SESSION)?.pending).toBe(true)
    await f.fireModelRequest(SESSION, 'primary')
    expect(h.state(SESSION)?.pending).toBe(false)
  })

  test('while our request is pending neither path reads the context again', async () => {
    const { f } = await boot()
    setCtx(f, HARD)
    await f.fireStep(SESSION)
    expect(f.logOf('measure').length).toBe(1)
    await f.stepEnded(SESSION)
    await f.fireStep(SESSION)
    expect(f.logOf('measure').length).toBe(1)
    expect(f.logOf('hard.skip').map((l) => l.why)).toEqual(['pending', 'pending'])
  })

  test('the other path claims while this one is still reading: the late one steps aside and says so', async () => {
    const { f } = await boot()
    setCtx(f, HARD)
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    f.contextGate = () => gate
    const stepHook = f.fireStep(SESSION)
    f.push({ type: 'session.step.ended', data: { sessionID: SESSION, tokens: usage(1) } })
    await settle()
    release()
    await stepHook
    await settle()
    expect(f.calls.compact.length).toBe(1)
    const skip = f.logOf('hard.skip').find((l) => l.why === 'pending' && l.tokens !== undefined)
    expect(skip).toBeDefined()
  })

  test("a user's /compact marks the session busy: a late step.ended past the hard threshold queues nothing", async () => {
    const { f } = await boot()
    setCtx(f, HARD)
    f.push({ type: 'session.compaction.started', data: { sessionID: SESSION, reason: 'manual', inputID: 'user_1' } })
    await settle()
    await f.stepEnded(SESSION) // the context still holds the pre-compaction messages
    await f.fireStep(SESSION)
    expect(f.calls.compact.length).toBe(0)
    expect(f.logOf('hard.skip').map((l) => l.why)).toEqual(['compaction-running', 'compaction-running'])
    // it also holds back the soft check
    f.generateReply = SAFE
    setCtx(f, SOFT)
    await f.fireIdle(SESSION)
    expect(f.calls.generate.length).toBe(0)
    expect(f.logOf('soft.skip').some((l) => l.why === 'compaction-running')).toBe(true)
  })

  test('and the busy mark ends with the compaction (ended or failed), then the re-fire is held once', async () => {
    const { f, h } = await boot()
    setCtx(f, HARD)
    f.push({ type: 'session.compaction.started', data: { sessionID: SESSION, reason: 'manual', inputID: 'user_1' } })
    f.push({ type: 'session.compaction.ended', data: { sessionID: SESSION, reason: 'manual', text: 'sum' } })
    await settle()
    expect(h.state(SESSION)?.compactionRunning).toBe(false)
    await f.fireStep(SESSION) // the re-fire: stale context, held by pending
    expect(f.calls.compact.length).toBe(0)
    expect(f.logOf('hard.skip').at(-1)).toMatchObject({ why: 'pending' })
    f.push({ type: 'session.compaction.started', data: { sessionID: SESSION, reason: 'manual', inputID: 'user_2' } })
    failed(f, { inputID: 'user_2' })
    await settle()
    expect(h.state(SESSION)?.compactionRunning).toBe(false)
  })

  test('a started compaction whose end never arrives stops holding the checks back after the stuck time', async () => {
    const { f, h } = await boot()
    setCtx(f, HARD)
    f.push({ type: 'session.compaction.started', data: { sessionID: SESSION, reason: 'manual', inputID: 'user_1' } })
    await settle()
    f.advance(11 * 60_000)
    await f.fireStep(SESSION)
    expect(f.logOf('compaction.stuck').length).toBe(1)
    expect(h.state(SESSION)?.compactionRunning).toBe(false)
    expect(f.calls.compact.length).toBe(1)
  })
})

describe('clashes with the user and OpenCode', () => {
  test('the soft path waits while background work (a shell, a subagent) is running', async () => {
    const { f } = await boot()
    f.generateReply = SAFE
    setCtx(f, SOFT)
    await f.fireIdle(SESSION, { background: [{ kind: 'subagent', sessionID: SESSION }] })
    expect(f.calls.generate.length).toBe(0)
    expect(f.calls.compact.length).toBe(0)
    expect(f.logOf('soft.skip')[0]).toMatchObject({ why: 'background' })
    await f.fireIdle(SESSION) // the hook runs again when the work is done
    expect(f.calls.compact.length).toBe(1)
  })

  test('the idle hook does not read the context at all while a compaction is pending', async () => {
    const { f } = await boot()
    setCtx(f, HARD)
    await f.fireStep(SESSION) // pending
    const reads = f.logOf('measure').length
    await f.fireIdle(SESSION, { replayStepEnded: false })
    expect(f.logOf('measure').length).toBe(reads)
    expect(f.logOf('soft.skip').at(-1)).toMatchObject({ why: 'pending' })
  })

  test('the hard path does not wait for background work', async () => {
    const { f } = await boot()
    setCtx(f, HARD)
    await f.fireStep(SESSION)
    expect(f.calls.compact.length).toBe(1)
  })

  test('Esc (execution interrupted) cancels a running safety check as a plain cancel', async () => {
    const { f, h } = await boot()
    f.generateReply = () => new Promise<string>(() => {})
    setCtx(f, SOFT)
    const idle = f.fireIdle(SESSION, { replayStepEnded: false })
    await settle()
    expect(h.state(SESSION)?.trigger.phase).toBe('checking')
    f.push({ type: 'session.execution.interrupted', data: { sessionID: SESSION, reason: 'user' } })
    await settle()
    await idle
    expect(h.state(SESSION)?.trigger.phase).toBe('idle')
    expect(h.state(SESSION)?.trigger.backoff).toBeNull() // not a "no answer": no back-off
    expect(f.calls.compact.length).toBe(0)
    expect(f.logOf('check.end')[0]).toMatchObject({ reason: 'aborted' })
  })

  test('a prompt that arrives while the idle hook is still reading stops it before it starts a check', async () => {
    const { f } = await boot()
    f.generateReply = SAFE
    setCtx(f, SOFT)
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    f.contextGate = () => gate
    const idle = f.fireIdle(SESSION, { replayStepEnded: false })
    await settle()
    await f.hooks.get('prompt')!({ sessionID: SESSION })
    release()
    await idle
    expect(f.calls.generate.length).toBe(0)
    expect(f.calls.compact.length).toBe(0)
    expect(f.logOf('soft.skip').at(-1)).toMatchObject({ why: 'prompt-arrived' })
  })

  test("OpenCode's own automatic compaction is warned about and its handoff is labelled auto", async () => {
    const { f } = await boot()
    f.push({ type: 'session.compaction.started', data: { sessionID: SESSION, reason: 'auto', inputID: 'oc_auto_1' } })
    await settle()
    expect(f.logOf('compaction.auto-seen').length).toBe(1)
    expect(f.warnings.some((w) => w.includes('compaction.auto-seen'))).toBe(true)
    await f.runCompaction(SESSION)
    expect(f.calls.generate[0]!.prompt).toContain('what started this compaction (auto)')
    expect(f.logOf('handoff.done')[0]).toBeDefined()
    // the label goes away with that compaction
    f.push({ type: 'session.compaction.ended', data: { sessionID: SESSION, reason: 'auto', text: 'x' } })
    await settle()
    await f.runCompaction(SESSION)
    expect(f.calls.generate[1]!.prompt).toContain('what started this compaction (manual)')
  })

  test('a compact request that merged into a waiting compaction with another delivery mode is logged', async () => {
    const { f } = await boot()
    f.compactImpl = async () => ({ id: 'inbox_9', delivery: 'queue' })
    setCtx(f, HARD)
    await f.fireStep(SESSION)
    expect(f.logOf('compact.merged')[0]).toMatchObject({ requested: 'steer', existing: 'queue', inputID: 'inbox_9' })
    expect(f.warnings.some((w) => w.includes('compact.merged'))).toBe(true)
  })

  test('a compact() answer without an id does not break anything', async () => {
    const { f, h } = await boot()
    f.compactImpl = async () => ({}) as any
    setCtx(f, HARD)
    await f.fireStep(SESSION)
    expect(h.state(SESSION)?.ownIds.size).toBe(0)
    expect(f.logOf('compact.requested')[0]).toMatchObject({ inputID: null })
  })
})

describe('the handoff after a cancel', () => {
  const slowReply = (): { release: () => void; reply: () => Promise<string> } => {
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    return { release, reply: async () => (await gate, GOOD_REPLY) }
  }

  for (const [name, cancel] of [
    ['a failed (aborted) compaction event', (f: Fake) => failed(f, { error: { type: 'aborted', message: 'Compaction cancelled' } })],
    ['the execution interrupted event', (f: Fake) => f.push({ type: 'session.execution.interrupted', data: { sessionID: SESSION, reason: 'user' } })],
    ['the session being deleted', (f: Fake) => f.push({ type: 'session.deleted', data: { sessionID: SESSION } })],
  ] as const) {
    test(`${name} while the model writes: nothing is rotated, written or put when the reply returns`, async () => {
      const { f } = await boot()
      const slow = slowReply()
      f.generateReply = slow.reply
      const run = f.runCompaction(SESSION)
      await settle()
      expect(f.calls.generate.length).toBe(1)
      cancel(f)
      await settle()
      slow.release()
      const out = await run
      expect(out.result).toBeUndefined()
      expect(existsSync(join(dirOf(f), 'handoff.md'))).toBe(false)
      expect(existsSync(join(dirOf(f), 'session-rules.md'))).toBe(false)
      expect(f.calls.put.length).toBe(0)
      expect(f.logOf('handoff.discarded')[0]).toMatchObject({ why: 'compaction-cancelled' })
    })
  }

  test('an interrupt for another reason ("superseded", "inactivity") does not discard a good handoff', async () => {
    for (const reason of ['superseded', 'inactivity']) {
      const { f } = await boot()
      const slow = slowReply()
      f.generateReply = slow.reply
      const run = f.runCompaction(SESSION)
      await settle()
      f.push({ type: 'session.execution.interrupted', data: { sessionID: SESSION, reason } })
      await settle()
      slow.release()
      expect((await run).result?.summary).toContain('## Handoff')
      expect(existsSync(join(dirOf(f), 'handoff.md'))).toBe(true)
      expect(f.logOf('handoff.discarded').length).toBe(0)
    }
  })

  test('a "shutdown" interrupt does discard it', async () => {
    const { f } = await boot()
    const slow = slowReply()
    f.generateReply = slow.reply
    const run = f.runCompaction(SESSION)
    await settle()
    f.push({ type: 'session.execution.interrupted', data: { sessionID: SESSION, reason: 'shutdown' } })
    await settle()
    slow.release()
    expect((await run).result).toBeUndefined()
  })

  test('cancelled while the git status is being read: the model is not even asked', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const { f } = await boot({}, '2.6.4', { deps: { git: async () => (await gate, '## main (clean)') } })
    const run = f.runCompaction(SESSION)
    await settle()
    failed(f, { error: { type: 'aborted' } })
    await settle()
    release()
    const out = await run
    expect(out.result).toBeUndefined()
    expect(f.calls.generate.length).toBe(0)
    expect(f.logOf('handoff.discarded').length).toBe(1)
  })

  test('cancelled while the rules are being put: no result is handed back', async () => {
    const { f } = await boot()
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    f.putImpl = () => gate
    const run = f.runCompaction(SESSION)
    await settle()
    await sleep(20)
    expect(f.calls.put.length).toBe(1)
    failed(f, { error: { type: 'aborted' } })
    await settle()
    release()
    const out = await run
    expect(out.result).toBeUndefined()
    expect(f.logOf('handoff.discarded').length).toBe(1)
    expect(f.logOf('handoff.done').length).toBe(0)
  })

  test('a compaction that is not cancelled still writes everything', async () => {
    const { f } = await boot()
    const slow = slowReply()
    f.generateReply = slow.reply
    const run = f.runCompaction(SESSION)
    await settle()
    slow.release()
    const out = await run
    expect(out.result?.summary).toContain('## Handoff')
    expect(existsSync(join(dirOf(f), 'handoff.md'))).toBe(true)
    expect(f.calls.put.length).toBe(1)
  })

  test('only one handoff per session at a time; the second hook call leaves OpenCode to summarise', async () => {
    const { f } = await boot()
    const slow = slowReply()
    f.generateReply = slow.reply
    const first = f.runCompaction(SESSION)
    await settle()
    const second = await f.runCompaction(SESSION)
    expect(second.result).toBeUndefined()
    expect(f.calls.generate.length).toBe(1)
    expect(f.logOf('handoff.fallback').at(-1)).toMatchObject({ why: 'handoff-already-running' })
    slow.release()
    expect((await first).result?.summary).toContain('## Handoff')
    // once the first is done, a new one may run
    f.generateReply = async () => GOOD_REPLY
    expect((await f.runCompaction(SESSION)).result?.summary).toContain('## Handoff')
  })

  test('a handoff whose compaction was cancelled does not block the next one', async () => {
    const { f } = await boot()
    const slow = slowReply()
    f.generateReply = slow.reply
    const first = f.runCompaction(SESSION)
    await settle()
    failed(f, { error: { type: 'aborted' } })
    await settle()
    f.generateReply = async () => GOOD_REPLY
    const second = await f.runCompaction(SESSION)
    expect(second.result?.summary).toContain('## Handoff')
    slow.release()
    expect((await first).result).toBeUndefined() // the stale one writes nothing
    expect(readFileSync(join(dirOf(f), 'handoff.md'), 'utf8')).toContain('# Handoff')
    expect(f.calls.put.length).toBe(1)
  })
})

describe('the session rules pointer', () => {
  const NO_RULES = GOOD_REPLY.slice(0, GOOD_REPLY.indexOf('=====SESSION-RULES.md====='))

  test('the summary points at the instructions only when the put succeeded', async () => {
    const { f } = await boot()
    const ok = await f.runCompaction(SESSION)
    expect(ok.result?.summary).toContain('auto-compact-session-rules')
    expect(f.logOf('handoff.done')[0]).toMatchObject({ rules: 'instructions' })
    f.putImpl = async () => {
      throw new Error('no such route')
    }
    const failedPut = await f.runCompaction(SESSION)
    expect(failedPut.result?.summary).not.toContain('auto-compact-session-rules')
    expect(failedPut.result?.summary).toContain('## Session rules')
  })

  test('a put that hangs falls back to inline rules instead of wedging the compaction', async () => {
    const { f } = await boot({}, '2.6.4', { deps: { hostCallTimeoutMs: 40 } })
    f.putImpl = () => new Promise(() => {})
    const run = await f.runCompaction(SESSION)
    expect(run.result?.summary).toContain('## Session rules')
    expect(run.result?.summary).not.toContain('auto-compact-session-rules')
  })

  test('no rules at all: no pointer, no put, nothing to remove', async () => {
    const { f } = await boot()
    f.generateReply = async () => NO_RULES
    const run = await f.runCompaction(SESSION)
    expect(run.result?.summary).toContain('## Handoff')
    expect(run.result?.summary).not.toContain('auto-compact-session-rules')
    expect(run.result?.summary).not.toContain('## Session rules')
    expect(f.calls.put.length).toBe(0)
    expect(f.calls.remove.length).toBe(0)
  })

  test('rules that became empty are taken out of the instructions', async () => {
    const { f } = await boot()
    await f.runCompaction(SESSION)
    expect(f.calls.put.length).toBe(1)
    rmSync(join(dirOf(f), 'session-rules.md')) // the file is gone: readable, and empty
    f.generateReply = async () => NO_RULES
    const run = await f.runCompaction(SESSION)
    expect(f.calls.remove).toEqual([{ sessionID: SESSION, key: RULES_ENTRY_KEY }])
    expect(run.result?.summary).not.toContain('auto-compact-session-rules')
    // and only once
    await f.runCompaction(SESSION)
    expect(f.calls.remove.length).toBe(1)
  })

  test('a host without remove, or one that fails it, does not break the handoff', async () => {
    const { f } = await boot()
    await f.runCompaction(SESSION)
    rmSync(join(dirOf(f), 'session-rules.md'))
    f.generateReply = async () => NO_RULES
    f.removeImpl = async () => {
      throw new Error('404')
    }
    expect((await f.runCompaction(SESSION)).result?.summary).toContain('## Handoff')
    expect(f.logOf('rules.remove-failed').length).toBe(1)
    delete (f.ctx.session.instructions.entry as { remove?: unknown }).remove
    await f.runCompaction(SESSION)
    expect(f.logOf('rules.remove-unsupported').length).toBe(1)
  })

  test('an unreadable rules file keeps the old behaviour: the reply\'s new rules are not used, nothing is overwritten or removed', async () => {
    const { f } = await boot()
    mkdirSync(join(dirOf(f), 'session-rules.md'), { recursive: true }) // a folder where the file should be: reading fails
    const run = await f.runCompaction(SESSION) // GOOD_REPLY carries new rules
    expect(run.result?.summary).toContain('## Handoff')
    expect(f.calls.put.length).toBe(0)
    expect(f.calls.remove.length).toBe(0)
    expect(run.result?.summary).not.toContain('auto-compact-session-rules')
    expect(run.result?.summary).not.toContain('keep it short')
    expect(existsSync(join(dirOf(f), 'handoff.md'))).toBe(true)
    expect(f.logOf('handoff.files')[0]).toMatchObject({ rules: 'kept' })
  })
})

describe('scope changes', () => {
  test('a session moved out of the folder is dropped: no compaction for it afterwards', async () => {
    const { f, h } = await boot()
    setCtx(f, 100_000)
    await f.stepEnded(SESSION)
    expect(h.state(SESSION)).toBeDefined()
    f.sessions.set(SESSION, { id: SESSION, model: MODEL, location: { directory: '/somewhere/else' } })
    f.push({ type: 'session.moved', data: { sessionID: SESSION, location: { directory: '/somewhere/else' }, projectID: 'p' } })
    await settle()
    expect(h.state(SESSION)).toBeUndefined()
    setCtx(f, HARD)
    await f.stepEnded(SESSION)
    await f.fireStep(SESSION)
    expect(f.calls.compact.length).toBe(0)
    expect(f.logOf('scope.skip').at(-1)).toMatchObject({ why: 'other-location' })
    expect(f.logOf('scope.forget')[0]).toMatchObject({ why: 'moved', wasInScope: true })
  })

  test('a session moved INTO the folder is picked up (its cached "out of scope" answer is dropped)', async () => {
    const { f, h } = await boot()
    f.addSession('mover', { location: { directory: '/elsewhere' } })
    setCtx(f, HARD, 'mover')
    await f.stepEnded('mover')
    expect(h.state('mover')).toBeNull()
    f.sessions.set('mover', { id: 'mover', model: MODEL, location: { directory: DIR } })
    f.push({ type: 'session.moved', data: { sessionID: 'mover', location: { directory: DIR }, projectID: 'p' } })
    await settle()
    expect(h.state('mover')).toBeUndefined()
    await f.stepEnded('mover')
    expect(f.calls.compact).toEqual([{ sessionID: 'mover', delivery: 'steer' }])
  })

  test('a decision in flight when the session moves away does not compact it', async () => {
    const { f } = await boot()
    setCtx(f, HARD)
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    f.contextGate = () => gate
    const step = f.fireStep(SESSION)
    await settle()
    f.push({ type: 'session.moved', data: { sessionID: SESSION, location: { directory: '/x' }, projectID: 'p' } })
    await settle()
    release()
    await step
    expect(f.calls.compact.length).toBe(0)
  })

  test('a lookup that was in flight when the session moved does not cache its stale answer', async () => {
    const { f, h } = await boot()
    f.addSession('late')
    setCtx(f, HARD, 'late')
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const realGet = f.ctx.session.get
    f.ctx.session.get = async (input) => {
      const info = await realGet(input)
      await gate
      return info // says "in scope": stale once the session has moved
    }
    const step = f.fireStep('late')
    await settle()
    f.push({ type: 'session.moved', data: { sessionID: 'late', location: { directory: '/x' }, projectID: 'p' } })
    await settle()
    release()
    await step
    expect(h.state('late')).toBeUndefined() // not cached
    expect(f.calls.compact.length).toBe(0)
    expect(f.logOf('scope.lookup-stale').length).toBe(1)
  })

  test('paths are compared after following symlinks, whichever side holds the link', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ac-scope-'))
    const real = join(root, 'real')
    const link = join(root, 'link')
    mkdirSync(real)
    symlinkSync(real, link)
    for (const [pluginDir, sessionDir] of [[link, real], [real, link]] as const) {
      const f = makeFake({}, { directory: pluginDir })
      open.push(f)
      f.addSession(SESSION, { location: { directory: sessionDir } })
      const h = await f.start()
      await settle()
      setCtx(f, HARD)
      await f.fireStep(SESSION)
      expect(h.state(SESSION)).toBeDefined()
      expect(f.calls.compact.length).toBe(1)
    }
    // a different real folder is still out
    const other = join(root, 'other')
    mkdirSync(other)
    const f = makeFake({}, { directory: link })
    open.push(f)
    f.addSession(SESSION, { location: { directory: other } })
    await f.start()
    await settle()
    setCtx(f, HARD)
    await f.fireStep(SESSION)
    expect(f.calls.compact.length).toBe(0)
  })

  test('when both sides name a workspace it must match; a missing one does not exclude', async () => {
    const f = makeFake({})
    open.push(f)
    ;(f.ctx.location as { workspaceID?: string }).workspaceID = 'w1'
    f.addSession('same', { location: { directory: DIR, workspaceID: 'w1' } })
    f.addSession('other', { location: { directory: DIR, workspaceID: 'w2' } })
    f.addSession('none', { location: { directory: DIR } })
    const h = await f.start()
    await settle()
    for (const id of ['same', 'other', 'none']) {
      setCtx(f, HARD, id)
      await f.fireStep(id)
    }
    expect(f.calls.compact.map((c) => c.sessionID).sort()).toEqual(['none', 'same'])
    expect(h.state('other')).toBeNull()
    expect(f.logOf('scope.skip').find((l) => l.sessionID === 'other')).toMatchObject({ why: 'other-workspace' })
  })

  test('state is pruned: our ids after a compaction ends or fails, and everything for a deleted session', async () => {
    const { f, h } = await boot()
    f.addSession('elsewhere', { location: { directory: '/other' } })
    setCtx(f, HARD)
    await f.fireStep(SESSION)
    expect(h.state(SESSION)?.ownIds.size).toBe(1)
    await f.replayCompaction(SESSION, { inputID: 'inbox_1', refireMessages: [compactionMsg()] })
    expect(h.state(SESSION)?.ownIds.size).toBe(0)
    await f.fireModelRequest(SESSION, 'primary')
    setCtx(f, HARD)
    f.messages.set(SESSION, [compactionMsg(), assistantMsg(usage(20_000, 100))])
    await f.fireStep(SESSION) // baseline
    f.messages.set(SESSION, [compactionMsg(), assistantMsg(usage(HARD + 60_000, 100))])
    await f.fireStep(SESSION)
    expect(h.state(SESSION)?.ownIds.size).toBe(1)
    failed(f, { inputID: 'inbox_2' })
    await settle()
    expect(h.state(SESSION)?.ownIds.size).toBe(0)

    await f.stepEnded('elsewhere')
    expect(h.state('elsewhere')).toBeNull()
    f.calls.storage.set(`paused:${SESSION}`, true)
    f.push({ type: 'session.deleted', data: { sessionID: 'elsewhere' } })
    f.push({ type: 'session.deleted', data: { sessionID: SESSION } })
    await settle()
    expect(h.state('elsewhere')).toBeUndefined()
    expect(h.state(SESSION)).toBeUndefined()
    expect(f.calls.storage.has(`paused:${SESSION}`)).toBe(false)
  })
})

describe('smaller corrections', () => {
  test('the log reads in the order things happened: the state change before the compaction request', async () => {
    const { f } = await boot()
    setCtx(f, HARD)
    await f.fireStep(SESSION)
    const events = f.log().map((l) => l.ev)
    expect(events.indexOf('trigger.state')).toBeGreaterThan(-1)
    expect(events.indexOf('trigger.state')).toBeLessThan(events.indexOf('compact.requested'))
    expect(f.logOf('trigger.state')[0]).toMatchObject({ from: 'idle', to: 'compacting' })
  })

  test('the pause command: only the first word decides, so "pause on this session" pauses', async () => {
    const { f, h } = await boot()
    const run = async (prompt: string): Promise<void> => void (await f.commands.get('auto-compact-pause')!({ sessionID: SESSION, prompt }))
    await run('pause on this session')
    expect(h.state(SESSION)?.trigger.paused).toBe(true)
    await run('on')
    expect(h.state(SESSION)?.trigger.paused).toBe(false)
    await run('off')
    expect(h.state(SESSION)?.trigger.paused).toBe(true)
    await run('resume please')
    expect(h.state(SESSION)?.trigger.paused).toBe(false)
    await run('whatever') // anything else toggles
    expect(h.state(SESSION)?.trigger.paused).toBe(true)
  })

  test('a session lookup that hangs inside the compaction hook falls back to OpenCode\'s own summary', async () => {
    const { f } = await boot({}, '2.6.4', { deps: { hostCallTimeoutMs: 40 } })
    f.addSession('slow')
    f.ctx.session.get = () => new Promise(() => {})
    const run = await f.runCompaction('slow')
    expect(run.result).toBeUndefined()
    expect(f.calls.generate.length).toBe(0)
  })

  test('with a separate compaction model there is no false "model changed" warning', async () => {
    const { f } = await boot()
    const compactionModel = { id: 'small-summariser', providerID: 'omlx' }
    await f.hooks.get('compaction')!({ sessionID: SESSION, model: compactionModel, messages: [{ role: 'user', content: [{ type: 'text', text: 'x' }] }] })
    await f.fireModelRequest(SESSION, 'primary', MODEL) // the session kept its model
    expect(f.logOf('model.changed-after-compaction').length).toBe(0)
  })

  test('a session with no model of its own gives no false "model changed" warning', async () => {
    const { f } = await boot()
    f.addSession('nomodel', { model: undefined })
    await f.runCompaction('nomodel')
    await f.fireModelRequest('nomodel', 'primary', MODEL)
    expect(f.logOf('model.changed-after-compaction').length).toBe(0)
  })

  test('step-hook.never-fired waits for two step ends with no step hook between them', async () => {
    const { f } = await boot({}, '2.6.4')
    setCtx(f, 100_000)
    await f.stepEnded(SESSION) // can be the step that was already running when the plugin reloaded
    expect(f.logOf('step-hook.never-fired').length).toBe(0)
    await f.fireStep(SESSION)
    await f.stepEnded(SESSION)
    expect(f.logOf('step-hook.never-fired').length).toBe(0)
  })
})
