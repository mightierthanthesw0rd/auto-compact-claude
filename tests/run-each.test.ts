import { test, expect } from 'claude-code/testing'
import { runEach } from '../hooks/lib/run-each'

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
