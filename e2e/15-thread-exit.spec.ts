// A thread's Claude process that ends without Orbit closing it (here: killed from outside, as a crash would) says so in
// the thread, with what stopped, and the next message resumes the conversation. Real turns.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { close, DATA, launch, shot, TAG, type Launched } from './harness'
import { Orbit } from './hive'

// the Claude processes Orbit started (its children), as a crash would end them
function killClaudeChildren(parent: number): number {
  const out = execFileSync('powershell.exe', ['-NoProfile', '-Command',
    `Get-CimInstance Win32_Process -Filter "Name='claude.exe' and ParentProcessId=${parent}" | ForEach-Object { Stop-Process -Id $_.ProcessId -Force; $_.ProcessId }`], { encoding: 'utf8' })
  return out.split(/\s+/).filter(Boolean).length
}

test.describe.serial('a thread process that ends by itself', () => {
  let l: Launched
  let h: Orbit
  test.beforeAll(async () => { l = await launch(); h = new Orbit(l.page) })
  test.afterAll(async () => { await close(l) })

  test('the thread says it stopped, and the next message carries on', async () => {
    test.setTimeout(300_000)
    test.skip(process.platform !== 'win32', 'kills claude.exe with PowerShell')
    await h.newSession()
    expect((await h.sendAndWait(`${TAG}: remember the word marten. Reply with only ok.`)).toLowerCase()).toContain('ok')
    expect(killClaudeChildren(await l.app.evaluate(() => process.pid))).toBeGreaterThan(0)
    await expect(h.errors().last()).toContainText(/Claude Code stopped unexpectedly/, { timeout: 30_000 })
    await expect(h.errors().last()).toContainText(/Your next message starts it again/)
    await expect(h.errors().last().locator('.errcard-h')).toHaveText('Claude Code stopped') // its title, not The turn failed
    await expect(h.errors().last().getByTestId('error-retry')).toHaveCount(0) // no turn was cut off: nothing to try again
    await shot(l.page, 'thread-exit-note')
    const log = readFileSync(join(DATA, 'hive', 'thread-exits.log'), 'utf8').trim().split('\n').map((x) => JSON.parse(x))
    expect(log.at(-1)).toMatchObject({ agent: 'claude' })
    expect(log.at(-1).sessionId).toBeTruthy()
    const reply = await h.sendAndWait(`${TAG}: which word did I ask you to remember? Reply with only that word.`)
    expect(reply.toLowerCase()).toContain('marten')
  })
})
