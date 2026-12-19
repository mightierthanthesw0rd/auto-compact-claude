// Adapter tests for opencode/plugin.ts with a fake OpenCode context (tests/opencode-fake.ts).

import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { PAUSE_COMMAND, PLUGIN_VERSION, RULES_ENTRY_KEY, withTimeout } from '../opencode/plugin'
import type { PluginHandle } from '../opencode/plugin'
import {
  DIR,
  GOOD_REPLY,
  MODEL,
  assistantMsg,
  compactionMsg,
  makeFake,
  settle,
  sleep,
  toolPart,
  usage,
  userMsg,
} from './opencode-fake'
import type { Fake } from './opencode-fake'

const SESSION = 's1'
const open: Fake[] = []

async function boot(options: Record<string, unknown> = {}, version = '2.6.4'): Promise<{ f: Fake; h: PluginHandle }> {
  const f = makeFake(options, { version })
  open.push(f)
  f.addSession(SESSION)
  const h = await f.start()
  await settle()
  return { f, h }
}
afterEach(async () => {
  for (const f of open.splice(0)) await f.stop()
})

const setCtx = (f: Fake, input: number, extra: SessionMsgs = []): void => {
  f.messages.set(SESSION, [userMsg('go'), assistantMsg(usage(input, 100)), ...extra])
}
type SessionMsgs = Parameters<Fake['messages']['set']>[1]

const SOFT = 160_000 // above the default soft threshold (150,000), below the hard one
const HARD = 205_000 // above the default hard threshold (200,000)
const SAFE = async (): Promise<string> => 'SAFE'

describe('soft threshold (the idle hook)', () => {
  test('idle reads the size from ctx.session.context() before any step.ended event arrives, checks, then queues the compaction', async () => {
    const { f } = await boot()
    f.generateReply = SAFE
    setCtx(f, SOFT)
    await f.fireIdle(SESSION) // no step.ended event was ever delivered
    expect(f.calls.generate.length).toBe(1)
    expect(f.calls.generate[0]!.prompt).toContain('user: go')
    expect(f.calls.generate[0]!.prompt).toContain('Reply with only `SAFE` or `NOT-NOW')
    expect(f.calls.compact).toEqual([{ sessionID: SESSION, delivery: 'queue' }])
    expect(f.logOf('measure').find((l) => l.via === 'idle')?.tokens).toBe(SOFT + 100)
  })

  test('the safety check gets a bounded recent tail, not the whole transcript', async () => {
    const { f } = await boot({ safetyTailChars: 5_000 })
    f.generateReply = SAFE
    const old = Array.from({ length: 40 }, (_, i) => userMsg(`old-${i}-${'q'.repeat(2_000)}`))
    f.messages.set(SESSION, [...old, assistantMsg(usage(SOFT, 100), [toolPart('c1', 'read', `HEAD${'z'.repeat(50_000)}TAIL`)]), userMsg('LATEST')])
    await f.fireIdle(SESSION)
    const prompt = f.calls.generate[0]!.prompt
    expect(prompt).toContain('LATEST')
    expect(prompt).not.toContain('old-0-')
    expect(prompt.length).toBeLessThan(5_000 + 3_000) // tail + the check's own wording
  })

  test('a not-now verdict queues nothing and backs off for the next turn ends', async () => {
    const { f } = await boot()
    f.generateReply = async () => 'NOT-NOW: editing a file'
    setCtx(f, SOFT)
    await f.fireIdle(SESSION)
    await f.fireIdle(SESSION)
    await f.fireIdle(SESSION)
    expect(f.calls.compact.length).toBe(0)
    expect(f.calls.generate.length).toBe(1) // the later turn ends are held by the backoff
    expect(f.logOf('check.end')[0]).toMatchObject({ outcome: 'not-now', reason: 'editing a file' })
  })

  test('below the soft threshold nothing runs', async () => {
    const { f } = await boot()
    setCtx(f, 100_000)
    await f.fireIdle(SESSION)
    expect(f.calls.generate.length).toBe(0)
    expect(f.calls.compact.length).toBe(0)
  })

  test('a safety check that takes too long counts as no answer', async () => {
    const { f } = await boot({ safetyTimeoutMs: 30 })
    f.generateReply = () => new Promise<string>(() => {})
    setCtx(f, SOFT)
    await f.fireIdle(SESSION)
    expect(f.calls.compact.length).toBe(0)
    expect(f.logOf('check.end')[0]).toMatchObject({ outcome: 'no-answer', reason: 'timeout' })
  })

  test('a user prompt during the check cancels it (a plain cancel, no compaction)', async () => {
    const { f, h } = await boot()
    f.generateReply = () => new Promise<string>(() => {})
    setCtx(f, SOFT)
    const idle = f.fireIdle(SESSION)
    await settle()
    expect(h.state(SESSION)?.trigger.phase).toBe('checking')
    await f.hooks.get('prompt')!({ sessionID: SESSION })
    await idle
    expect(f.calls.compact.length).toBe(0)
    expect(h.state(SESSION)?.trigger.phase).toBe('idle')
  })

  test('idle re-fires right after a compaction queued from idle: no measurement, so nothing happens', async () => {
    const { f } = await boot()
    f.generateReply = SAFE
    setCtx(f, SOFT)
    await f.fireIdle(SESSION)
    expect(f.calls.compact.length).toBe(1)
    f.push({ type: 'session.compaction.started', data: { sessionID: SESSION, reason: 'manual', inputID: 'inbox_1' } })
    f.push({ type: 'session.compaction.ended', data: { sessionID: SESSION, reason: 'manual', text: 'x' } })
    await settle()
    f.messages.set(SESSION, [compactionMsg()])
    await f.fireIdle(SESSION)
    expect(f.calls.compact.length).toBe(1)
    expect(f.calls.generate.length).toBe(1)
  })
})

describe('hard threshold (step hook first, step.ended as the backup)', () => {
  test('the step hook preempts: steer compaction, no safety check', async () => {
    const { f } = await boot()
    setCtx(f, HARD)
    await f.fireStep(SESSION)
    expect(f.calls.compact).toEqual([{ sessionID: SESSION, delivery: 'steer' }])
    expect(f.calls.generate.length).toBe(0)
    expect(f.logOf('compact.requested')[0]).toMatchObject({ via: 'step', delivery: 'steer' })
  })

  test('tool results inside the last assistant message count (chars/3), so the hook can fire before the next model call', async () => {
    const { f } = await boot()
    // measured 180,100 is under the hard threshold; 60,000 chars of result add 20,000 tokens
    f.messages.set(SESSION, [userMsg('go'), assistantMsg(usage(180_000, 100), [toolPart('c1', 'read', 'x'.repeat(60_000))])])
    await f.fireStep(SESSION)
    expect(f.calls.compact.length).toBe(1)
    expect(f.logOf('measure')[0]).toMatchObject({ measured: 180_100, trailing: 20_000, tokens: 200_100 })
  })

  test('below the hard threshold the step hook does nothing', async () => {
    const { f } = await boot()
    setCtx(f, SOFT)
    await f.fireStep(SESSION)
    expect(f.calls.compact.length).toBe(0)
    expect(f.calls.generate.length).toBe(0) // the soft check belongs to the idle hook
  })

  test('backup path: the step hook never fires (2.5.1), session.step.ended compacts', async () => {
    const { f } = await boot({}, '2.5.1')
    setCtx(f, HARD)
    await f.stepEnded(SESSION)
    expect(f.calls.compact).toEqual([{ sessionID: SESSION, delivery: 'steer' }])
    expect(f.logOf('compact.requested')[0]).toMatchObject({ via: 'event' })
    expect(f.logOf('step-hook.never-fired').length).toBe(0) // expected on 2.5.1: no warning
  })

  test('on 2.6+ a step.ended with no step hook ever fired logs a warning, once', async () => {
    const { f } = await boot({}, '2.6.4')
    setCtx(f, 100_000)
    await f.stepEnded(SESSION)
    await f.stepEnded(SESSION)
    const warn = f.logOf('step-hook.never-fired')
    expect(warn.length).toBe(1)
    expect(f.warnings.filter((w) => w.includes('step-hook.never-fired')).length).toBe(1)
  })

  test('no warning once the step hook has fired', async () => {
    const { f } = await boot({}, '2.6.4')
    setCtx(f, 100_000)
    await f.fireStep(SESSION)
    await f.stepEnded(SESSION)
    expect(f.logOf('step-hook.never-fired').length).toBe(0)
  })

  test('one crossing seen by both paths compacts once, whichever arrives first', async () => {
    for (const hookFirst of [true, false]) {
      const { f } = await boot()
      setCtx(f, HARD)
      if (hookFirst) {
        f.push({ type: 'session.step.ended', data: { sessionID: SESSION, tokens: usage(1) } })
        await Promise.all([f.fireStep(SESSION), settle()])
      } else {
        f.push({ type: 'session.step.ended', data: { sessionID: SESSION, tokens: usage(1) } })
        await sleep(0)
        await Promise.all([f.fireStep(SESSION), settle()])
      }
      await settle()
      expect(f.calls.compact.length).toBe(1)
      await f.stop()
    }
  })

  test('two hook calls in the same tick claim once', async () => {
    const { f } = await boot()
    setCtx(f, HARD)
    await Promise.all([f.fireStep(SESSION), f.fireStep(SESSION)])
    expect(f.calls.compact.length).toBe(1)
  })
})

describe('the shared pending flag and the loop guard', () => {
  test('flag: set on the request; kept through compaction.ended; cleared by the next primary model.request', async () => {
    const { f, h } = await boot()
    setCtx(f, HARD)
    await f.fireStep(SESSION)
    expect(h.state(SESSION)?.pending).toBe(true)
    f.push({ type: 'session.compaction.started', data: { sessionID: SESSION, reason: 'manual', inputID: 'inbox_1' } })
    f.push({ type: 'session.compaction.ended', data: { sessionID: SESSION, reason: 'manual', text: 'sum' } })
    await settle()
    expect(h.state(SESSION)?.pending).toBe(true) // ended alone does not clear it
    // the hook re-fires in the same millisecond with only the compaction message in the context
    f.messages.set(SESSION, [compactionMsg()])
    await f.fireStep(SESSION)
    expect(f.calls.compact.length).toBe(1)
    await f.fireModelRequest(SESSION, 'compaction') // not a primary request
    expect(h.state(SESSION)?.pending).toBe(true)
    await f.fireModelRequest(SESSION, 'primary')
    expect(h.state(SESSION)?.pending).toBe(false)
  })

  test('flag: cleared by a failed compaction, which counts as a failure and allows a retry', async () => {
    const { f, h } = await boot()
    setCtx(f, HARD)
    await f.fireStep(SESSION)
    f.push({ type: 'session.compaction.failed', data: { sessionID: SESSION, reason: 'manual', inputID: 'inbox_1', error: { message: 'model down' } } })
    await settle()
    expect(h.state(SESSION)?.pending).toBe(false)
    expect(h.state(SESSION)?.trigger.consecutiveFailures).toBe(1)
    await f.fireStep(SESSION)
    expect(f.calls.compact.length).toBe(2)
  })

  test('after our compaction the loop guard holds until the context has regrown', async () => {
    const { f, h } = await boot()
    setCtx(f, HARD)
    await f.fireStep(SESSION)
    f.push({ type: 'session.compaction.started', data: { sessionID: SESSION, reason: 'manual', inputID: 'inbox_1' } })
    f.push({ type: 'session.compaction.ended', data: { sessionID: SESSION, reason: 'manual', text: 'sum' } })
    await settle()
    expect(h.state(SESSION)?.trigger.loopGuard).toEqual({ armed: true, baseline: null })
    await f.fireModelRequest(SESSION, 'primary')

    // The first measurement after the compaction is large (the compaction did not help much): it becomes the baseline.
    f.messages.set(SESSION, [compactionMsg(), assistantMsg(usage(HARD, 100))])
    await f.fireStep(SESSION)
    expect(f.calls.compact.length).toBe(1)
    expect(f.logOf('trigger.loop-guard').at(-1)).toMatchObject({ action: 'baseline' })

    // Still within loopGuardTokens (50,000) of the baseline: held, even above the hard threshold.
    f.messages.set(SESSION, [compactionMsg(), assistantMsg(usage(HARD + 30_000, 100))])
    await f.fireStep(SESSION)
    expect(f.calls.compact.length).toBe(1)
    expect(f.logOf('trigger.loop-guard').at(-1)).toMatchObject({ action: 'held' })

    // Regrown by more than the guard: compacts again.
    f.messages.set(SESSION, [compactionMsg(), assistantMsg(usage(HARD + 60_000, 100))])
    await f.fireStep(SESSION)
    expect(f.calls.compact.length).toBe(2)
  })

  test('a stale measurement from before the compaction cannot trigger again', async () => {
    const { f } = await boot()
    setCtx(f, HARD)
    await f.fireStep(SESSION)
    f.push({ type: 'session.compaction.ended', data: { sessionID: SESSION, text: 'sum' } })
    await settle()
    await f.fireModelRequest(SESSION, 'primary')
    // pre-compaction usage still in the list, but older than the completed compaction
    f.messages.set(SESSION, [assistantMsg(usage(HARD, 100)), compactionMsg()])
    await f.fireStep(SESSION)
    await f.stepEnded(SESSION)
    expect(f.calls.compact.length).toBe(1)
  })

  test("a user's /compact (not ours) also resets the trigger and arms the loop guard", async () => {
    const { f, h } = await boot()
    setCtx(f, 100_000)
    await f.fireStep(SESSION)
    f.push({ type: 'session.compaction.started', data: { sessionID: SESSION, reason: 'manual', inputID: 'user_input' } })
    f.push({ type: 'session.compaction.ended', data: { sessionID: SESSION, reason: 'manual', text: 'sum' } })
    await settle()
    expect(h.state(SESSION)?.trigger.loopGuard.armed).toBe(true)
    expect(f.logOf('compaction.ended')[0]).toMatchObject({ own: false })
  })

  test('a compact() call that throws is a failed attempt; three in a row pause the session', async () => {
    const { f, h } = await boot()
    f.compactImpl = async () => {
      throw new Error('refused')
    }
    setCtx(f, HARD)
    for (let i = 0; i < 3; i++) await f.fireStep(SESSION)
    expect(f.calls.compact.length).toBe(3)
    expect(h.state(SESSION)?.pending).toBe(false)
    expect(h.state(SESSION)?.trigger.paused).toBe(true)
    expect(h.state(SESSION)?.trigger.pauseReason).toBe('failures')
    expect(f.calls.synthetic.at(-1)?.description).toBe('auto-compact: paused after 3 compaction failures (/auto-compact-pause to resume)')
    expect(f.calls.synthetic.at(-1)?.text).not.toContain('/auto-compact:pause')
    await f.fireStep(SESSION)
    expect(f.calls.compact.length).toBe(3) // paused
  })
})

describe('scope: only this plugin location, no child sessions', () => {
  test('events and hooks for other folders and child sessions are ignored, with one lookup per session', async () => {
    const { f } = await boot()
    f.addSession('elsewhere', { location: { directory: '/other/project' } })
    f.addSession('child', { parentID: SESSION })
    for (const id of ['elsewhere', 'child']) {
      f.messages.set(id, [userMsg('go'), assistantMsg(usage(HARD, 100))])
      for (let i = 0; i < 3; i++) {
        await f.fireStep(id)
        await f.fireIdle(id)
        await f.stepEnded(id)
      }
      f.push({ type: 'session.compaction.ended', data: { sessionID: id, text: 'x' } })
      await settle()
    }
    // a session the server does not know
    f.push({ type: 'session.step.ended', data: { sessionID: 'ghost', tokens: usage(1) } })
    await settle()
    expect(f.calls.compact.length).toBe(0)
    expect(f.calls.generate.length).toBe(0)
    expect(f.calls.get.filter((id) => id === 'elsewhere').length).toBe(1)
    expect(f.calls.get.filter((id) => id === 'child').length).toBe(1)
    expect(f.logOf('scope.skip').map((l) => l.why).sort()).toEqual(['child-session', 'other-location'])
  })

  test('a session in scope is looked up once however many hooks and events it sees', async () => {
    const { f } = await boot()
    setCtx(f, 100_000)
    for (let i = 0; i < 5; i++) {
      await f.fireStep(SESSION)
      await f.fireIdle(SESSION)
      await f.stepEnded(SESSION)
    }
    expect(f.calls.get.filter((id) => id === SESSION).length).toBe(1)
  })

  test('the handoff is not written for a child or other-location session (OpenCode summarises itself)', async () => {
    const { f } = await boot()
    f.addSession('child', { parentID: SESSION })
    const run = await f.runCompaction('child')
    expect(run.result).toBeUndefined()
    expect(f.calls.generate.length).toBe(0)
  })
})

describe('the handoff (compaction hook)', () => {
  test('writes our handoff as the summary, saves the files, and puts the session rules into the instructions', async () => {
    const { f } = await boot()
    const run = await f.runCompaction(SESSION)
    expect(run.result?.summary).toContain('## Handoff\n# Handoff — main session')
    expect(run.result?.summary).toContain('not from the user')
    expect(run.result?.summary).not.toContain('## Session rules') // they went into the instructions
    const dir = join(f.stateRoot, 'auto-compact', 'opencode', SESSION)
    expect(readFileSync(join(dir, 'handoff.md'), 'utf8')).toStartWith('# Handoff — main session')
    expect(readFileSync(join(dir, 'session-rules.md'), 'utf8')).toContain('keep it short')
    expect(f.calls.put).toHaveLength(1)
    expect(f.calls.put[0]).toMatchObject({ sessionID: SESSION, key: RULES_ENTRY_KEY })
    expect(f.calls.put[0]!.value).toContain('keep it short')
    expect(f.logOf('handoff.done')[0]).toMatchObject({ sessionID: SESSION })
  })

  test('the prompt holds the whole transcript with tool calls and results, and names AGENTS.md', async () => {
    const { f } = await boot()
    await f.runCompaction(SESSION)
    const prompt = f.calls.generate[0]!.prompt
    expect(prompt).toContain('user: please fix the bug')
    expect(prompt).toContain('tool_use read (c1): {"path":"a.ts"}')
    expect(prompt).toContain('tool_result (c1): file body')
    expect(prompt).toContain('AGENTS.md')
    expect(prompt).not.toContain('CLAUDE.md')
    expect(prompt).not.toContain('a AGENTS.md')
    expect(prompt).toContain('## main...origin/main (clean)') // git facts
    expect(f.calls.generate[0]!.model).toEqual({ id: MODEL.id, providerID: MODEL.providerID })
  })

  test("a user's /compact gets the handoff too, labelled manual; our own request is labelled plugin", async () => {
    const { f } = await boot()
    await f.runCompaction(SESSION)
    expect(f.calls.generate[0]!.prompt).toContain('what started this compaction (manual)')
    setCtx(f, HARD)
    await f.fireStep(SESSION)
    await f.runCompaction(SESSION)
    expect(f.calls.generate[1]!.prompt).toContain('what started this compaction (plugin)')
  })

  test('the existing session rules go into the next handoff prompt', async () => {
    const { f } = await boot()
    await f.runCompaction(SESSION)
    await f.runCompaction(SESSION)
    expect(f.calls.generate[1]!.prompt).toContain('- keep it short (2026-12-19)')
    const dir = join(f.stateRoot, 'auto-compact', 'opencode', SESSION)
    expect(existsSync(join(dir, 'handoff.prev1.md'))).toBe(true) // the first snapshot rotated
  })

  test('text before Part 1 is stripped', async () => {
    const { f } = await boot()
    f.generateReply = async () => `Part 1: handoff.md\n\n${GOOD_REPLY}`
    const run = await f.runCompaction(SESSION)
    expect(run.result?.summary).not.toContain('Part 1: handoff.md')
    expect(readFileSync(join(f.stateRoot, 'auto-compact', 'opencode', SESSION, 'handoff.md'), 'utf8')).toStartWith('# Handoff')
    expect(f.logOf('handoff.reply')[0]!.strippedChars).toBeGreaterThan(0)
  })

  test('an invalid reply leaves the result unset, so OpenCode summarises itself', async () => {
    const { f } = await boot()
    f.generateReply = async () => 'sorry, I cannot do that'
    const run = await f.runCompaction(SESSION)
    expect(run.result).toBeUndefined()
    expect(f.calls.put.length).toBe(0)
    expect(existsSync(join(f.stateRoot, 'auto-compact', 'opencode', SESSION, 'handoff.md'))).toBe(false)
    expect(f.logOf('handoff.fallback')[0]).toMatchObject({ why: 'invalid-reply' })
  })

  test('a generate failure leaves the result unset', async () => {
    const { f } = await boot()
    f.generateReply = async () => {
      throw new Error('model down')
    }
    const run = await f.runCompaction(SESSION)
    expect(run.result).toBeUndefined()
    expect(f.logOf('handoff.fallback')[0]).toMatchObject({ why: 'error' })
  })

  test('a call that outlasts the timeout leaves the result unset', async () => {
    const { f } = await boot({ handoffTimeoutMs: 50 })
    f.generateReply = () => new Promise<string>(() => {})
    const t0 = Date.now()
    const run = await f.runCompaction(SESSION)
    expect(Date.now() - t0).toBeLessThan(2_000)
    expect(run.result).toBeUndefined()
    expect(f.logOf('handoff.fallback')[0]).toMatchObject({ why: 'timeout' })
  })

  test('a prompt estimated over 235k tokens (chars/3) has its largest tool results trimmed to fit', async () => {
    const { f } = await boot()
    const msgs: any[] = [{ role: 'user', content: [{ type: 'text', text: 'start the job' }] }]
    for (let i = 0; i < 10; i++) {
      msgs.push({ role: 'assistant', content: [{ type: 'tool-call', id: `c${i}`, name: 'read', input: { n: i } }] })
      msgs.push({ role: 'tool', content: [{ type: 'tool-result', id: `c${i}`, name: 'read', result: { type: 'text', value: `HEAD${i}${'m'.repeat(300_000)}TAIL${i}` } }] })
    }
    await f.runCompaction(SESSION, msgs) // ~3,000,000 characters of tool results
    const prompt = f.calls.generate[0]!.prompt
    expect(prompt.length).toBeLessThanOrEqual(235_000 * 3)
    expect(prompt).toContain('user: start the job')
    expect(prompt).toContain('HEAD0')
    expect(prompt).toContain('TAIL9')
    expect(prompt).toContain('trimmed to fit')
    const start = f.logOf('handoff.start')[0]!
    expect(start.trimmedBlocks).toBe(10)
    expect(start.promptTokensEst).toBeLessThanOrEqual(235_000)
  })

  test('when the rules cannot be put into the instructions they are shown inside the summary', async () => {
    const { f } = await boot()
    f.putImpl = async () => {
      throw new Error('no such route')
    }
    const run = await f.runCompaction(SESSION)
    expect(run.result?.summary).toContain('## Session rules')
    expect(run.result?.summary).toContain('keep it short')
  })

  test('a compaction that changes the session model is logged (OpenCode bug 70428)', async () => {
    const { f } = await boot()
    await f.runCompaction(SESSION)
    await f.fireModelRequest(SESSION, 'primary', { id: 'other-default', providerID: 'omlx' })
    expect(f.logOf('model.changed-after-compaction')).toHaveLength(1)
    expect(f.warnings.some((w) => w.includes('model.changed-after-compaction'))).toBe(true)
    const other = { id: 'other-default', providerID: 'omlx' }
    await f.hooks.get('compaction')!({ sessionID: SESSION, model: other, messages: [{ role: 'user', content: [{ type: 'text', text: 'x' }] }] })
    await f.fireModelRequest(SESSION, 'primary', other)
    expect(f.logOf('model.changed-after-compaction')).toHaveLength(1) // same model before and after: quiet
  })
})

describe('pause and resume', () => {
  const run = async (f: Fake, prompt?: unknown): Promise<void> => {
    await f.commands.get(PAUSE_COMMAND)!({ sessionID: SESSION, prompt, delivery: 'queue' })
  }

  test('the command toggles; paused sessions do not compact; the state is kept in ctx.storage; a note confirms it', async () => {
    const { f, h } = await boot()
    f.generateReply = SAFE
    await run(f)
    expect(h.state(SESSION)?.trigger.paused).toBe(true)
    expect(f.calls.storage.get(`paused:${SESSION}`)).toBe(true)
    expect(f.calls.synthetic.at(-1)).toMatchObject({ sessionID: SESSION, resume: false })
    expect(f.calls.synthetic.at(-1)!.description).toContain('paused')

    setCtx(f, HARD)
    await f.fireStep(SESSION)
    setCtx(f, SOFT)
    await f.fireIdle(SESSION)
    expect(f.calls.compact.length).toBe(0)
    expect(f.calls.generate.length).toBe(0)
    expect(f.logOf('hard.skip').at(-1)).toMatchObject({ why: 'paused' })
    expect(f.logOf('soft.skip').at(-1)).toMatchObject({ why: 'paused' })

    await run(f)
    expect(h.state(SESSION)?.trigger.paused).toBe(false)
    expect(f.calls.storage.has(`paused:${SESSION}`)).toBe(false)
    expect(f.calls.synthetic.at(-1)!.description).toContain('resumed')
    await f.fireIdle(SESSION)
    expect(f.calls.compact.length).toBe(1)
  })

  test('"pause" and "resume" arguments are explicit, not a toggle', async () => {
    const { f, h } = await boot()
    await run(f, 'pause')
    await run(f, [{ type: 'text', text: 'pause' }])
    expect(h.state(SESSION)?.trigger.paused).toBe(true)
    await run(f, 'resume')
    await run(f, 'resume')
    expect(h.state(SESSION)?.trigger.paused).toBe(false)
  })

  test('a pause stored by an earlier run is loaded with the session', async () => {
    const f = makeFake()
    open.push(f)
    f.addSession(SESSION)
    f.calls.storage.set(`paused:${SESSION}`, true)
    const h = await f.start()
    await settle()
    setCtx(f, HARD)
    await f.fireStep(SESSION)
    expect(h.state(SESSION)?.trigger.paused).toBe(true)
    expect(f.calls.compact.length).toBe(0)
  })

  test('the handoff still runs for the user\'s own /compact while paused', async () => {
    const { f } = await boot()
    await run(f)
    const out = await f.runCompaction(SESSION)
    expect(out.result?.summary).toContain('## Handoff')
  })

  test('if the confirmation note cannot be added the pause still takes effect and is logged', async () => {
    const { f, h } = await boot()
    f.ctx.session.synthetic = async () => {
      throw new Error('unsupported')
    }
    await run(f)
    expect(h.state(SESSION)?.trigger.paused).toBe(true)
    expect(f.logOf('pause')[0]).toMatchObject({ paused: true, confirmed: false })
  })
})

describe('withTimeout', () => {
  test('resolves with the value, the timeout or the abort, whichever comes first', async () => {
    expect(await withTimeout(Promise.resolve(7), 1_000)).toEqual({ kind: 'ok', value: 7 })
    expect(await withTimeout(new Promise<number>(() => {}), 20)).toEqual({ kind: 'timeout' })
    const ac = new AbortController()
    const p = withTimeout(new Promise<number>(() => {}), 1_000, ac.signal)
    ac.abort()
    expect(await p).toEqual({ kind: 'aborted' })
  })

  test('a failure before the timeout rejects; a failure after it is dropped', async () => {
    await expect(withTimeout(Promise.reject(new Error('x')), 1_000)).rejects.toThrow('x')
    let rejectLate: (e: Error) => void = () => {}
    const late = new Promise<number>((_, rej) => (rejectLate = rej))
    expect(await withTimeout(late, 10)).toEqual({ kind: 'timeout' })
    rejectLate(new Error('late'))
    await sleep(5) // no unhandled rejection
  })
})

test('the load line records the options in effect', async () => {
  const { f, h } = await boot({ softThreshold: 15_000, hardThreshold: 25_000, loopGuardTokens: 5_000 })
  expect(h.config.softThreshold).toBe(15_000)
  expect(f.logOf('load')[0]).toMatchObject({ soft: 15_000, hard: 25_000, loopGuard: 5_000, directory: DIR })
})

test('the adapter version matches the plugin manifest', () => {
  const manifest = JSON.parse(readFileSync(join(import.meta.dir, '..', '.claude-plugin', 'plugin.json'), 'utf8')) as { version: string }
  expect(PLUGIN_VERSION).toBe(manifest.version)
})
