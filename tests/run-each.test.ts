import { test, expect } from 'claude-code/testing'
import { keptAfterError, runEach } from '../hooks/lib/run-each'
import type { Effect } from '../hooks/lib/reducer'

// Review M4: an effect that throws must not drop a replay (submitUser) queued after it. The kit skips a
// throwing ui.* or state hook, so no effect can be made to throw through the stand-in host; the loop is
// tested here instead, as dispatch in hooks/register.ts uses it.
const keepReplay = (x: string) => x.startsWith('submitUser')

test('runEach: all run in order when none throws', async () => {
  const ran: string[] = []
  await runEach(['banner', 'toast', 'submitUser'], async x => { ran.push(x) }, keepReplay)
  expect(ran).toEqual(['banner', 'toast', 'submitUser'])
})
test('runEach: after a throw, only the kept items run, then the first error is rethrown (review M4)', async () => {
  const ran: string[] = []
  const run = async (x: string) => {
    ran.push(x)
    if (x === 'banner' || x === 'toast') throw new Error(`${x} failed`)
  }
  await expect(runEach(['banner', 'toast', 'scheduleCompact', 'submitUser'], run, keepReplay)).rejects.toThrow('banner failed')
  expect(ran).toEqual(['banner', 'submitUser'])
})
test('runEach: a kept item that throws after the first error does not replace it', async () => {
  const run = async (x: string) => { throw new Error(`${x} failed`) }
  await expect(runEach(['toast', 'submitUser'], run, keepReplay)).rejects.toThrow('toast failed')
})

// Entry 22: the wake's flag is cleared in the same result that carries submitWake, so dispatch keeps it too.
test('keptAfterError: dispatch keeps the replay and the wake after a throw, and nothing else (review M4; entry 22)', async () => {
  const effects: Effect[] = [
    { type: 'banner', text: null },
    { type: 'toast', text: 'Auto-compacted 1 -> 0' },
    { type: 'submitUser', text: 'held' },
    { type: 'submitWake', id: 1, missed: [] },
  ]
  const ran: string[] = []
  const run = async (e: Effect) => {
    ran.push(e.type)
    if (e.type === 'banner') throw new Error('banner failed')
  }
  await expect(runEach(effects, run, keptAfterError)).rejects.toThrow('banner failed')
  expect(ran).toEqual(['banner', 'submitUser', 'submitWake'])
})

// Entry 24: a restore after a Stop clears state.held just like the replay, so dispatch keeps it too,
// in order ahead of a wake that follows it in the same result.
test('keptAfterError: dispatch keeps the restore after a throw, and nothing else (entry 24)', async () => {
  const effects: Effect[] = [
    { type: 'banner', text: null },
    { type: 'toast', text: 'Auto-compact: not compacting; a turn ended (error) before the compaction could run' },
    { type: 'restoreHeld', text: 'held' },
    { type: 'submitWake', id: 1, missed: [] },
  ]
  const ran: string[] = []
  const run = async (e: Effect) => {
    ran.push(e.type)
    if (e.type === 'banner') throw new Error('banner failed')
  }
  await expect(runEach(effects, run, keptAfterError)).rejects.toThrow('banner failed')
  expect(ran).toEqual(['banner', 'restoreHeld', 'submitWake'])
})
