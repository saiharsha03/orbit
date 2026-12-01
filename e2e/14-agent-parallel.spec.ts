// A Gemini thread and a Claude thread working at the same time: while Gemini runs a long command, a Claude thread in
// another tab answers, the app's main process stays responsive, and Gemini's turn still finishes. Real turns.
import { expect, test } from '@playwright/test'
import { close, launch, shot, TAG, type Launched } from './harness'
import { Orbit } from './hive'

test.describe.serial('agents in parallel', () => {
  let l: Launched
  let h: Orbit
  test.beforeAll(async () => { l = await launch(); h = new Orbit(l.page) })
  test.afterAll(async () => { await close(l) })

  test('Claude answers while a Gemini thread runs a long command', async () => {
    test.setTimeout(600_000)
    // the main process's worst stall while both run: a call into it every 250 ms
    let worst = 0
    let probing = true
    const probe = (async () => {
      while (probing) {
        const t = Date.now()
        await l.app.evaluate(() => 1)
        worst = Math.max(worst, Date.now() - t)
        await new Promise((r) => setTimeout(r, 250))
      }
    })()

    await h.newSession()
    await h.id('agent-picker').click()
    await h.id('agent-list-gemini').click()
    await h.send(`${TAG}: run this shell command exactly: Start-Sleep -Seconds 75; echo plover-31 . Then reply with only what it printed.`)
    const card = h.id('ask-card').filter({ hasText: /Gemini wants to run a command/ })
    await expect(card).toBeVisible({ timeout: 180_000 })
    await card.getByTestId('perm-allow').click()
    await expect(h.working()).toHaveCount(1)
    const geminiTab = h.id('tab').nth((await h.id('tab').count()) - 1) // fixed now: a new tab opens after it

    await h.newSession()
    const t0 = Date.now()
    const reply = await h.sendAndWait(`${TAG}: reply with only the word heron.`, 120_000)
    const claudeMs = Date.now() - t0
    expect(reply.toLowerCase()).toContain('heron')
    await shot(l.page, 'parallel-claude-answered')

    await geminiTab.click()
    await h.waitIdle(300_000)
    expect(await h.lastReply()).toContain('plover-31')
    await shot(l.page, 'parallel-gemini-done')
    probing = false
    await probe
    console.log(`Claude answered in ${claudeMs} ms; worst main-process stall ${worst} ms`)
    expect(worst).toBeLessThan(2000)
  })
})
