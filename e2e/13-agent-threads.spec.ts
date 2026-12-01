// Any agent as a thread's main model. A new thread picked to Gemini (Antigravity's `agy acp`) runs a command only after
// the Allow card, then the thread switches to Claude, which answers from what Gemini did; a Codex thread
// (`codex app-server`) is denied a command on the card. Real turns on the user's own Gemini, Codex and Claude logins.
import { expect, test } from '@playwright/test'
import { close, launch, shot, TAG, type Launched } from './harness'
import { Orbit } from './hive'

test.describe.serial('agent threads', () => {
  let l: Launched
  let h: Orbit
  test.beforeAll(async () => { l = await launch(); h = new Orbit(l.page) })
  test.afterAll(async () => { await close(l) })

  const pickAgent = async (agent: 'claude' | 'codex' | 'gemini') => {
    await h.id('agent-picker').click()
    await h.id(`agent-list-${agent}`).click()
    await expect(h.id('agent-picker')).toContainText(new RegExp(agent, 'i'))
  }

  test('a Gemini thread asks before a command, runs it on Allow, and Claude takes over with what it did', async () => {
    test.setTimeout(600_000)
    await h.newSession()
    await pickAgent('gemini')
    // Gemini's own models in the model picker; no effort picker (the effort is in the model's name)
    await h.openPickers()
    await h.id('model-picker').click()
    await expect(h.id('model-list')).toContainText(/Gemini/, { timeout: 60_000 })
    await expect(h.id('effort-picker')).toHaveCount(0)
    await l.page.keyboard.press('Escape')
    await shot(l.page, 'agent-gemini-picked')

    await h.send(`${TAG}: run this shell command exactly: echo kestrel-5150 . Then reply with only what it printed.`)
    const card = h.id('ask-card').filter({ hasText: /Gemini wants to run a command/ })
    await expect(card).toBeVisible({ timeout: 180_000 })
    await expect(card.getByTestId('perm-what')).toContainText('echo kestrel-5150')
    await shot(l.page, 'agent-gemini-allow-card')
    await card.getByTestId('perm-allow').click()
    await h.waitIdle(300_000)
    expect(await h.lastReply()).toContain('kestrel-5150')
    await expect(h.id('head-model')).toContainText('Gemini')
    await shot(l.page, 'agent-gemini-answered')

    await pickAgent('claude')
    await expect(l.page.getByText(/Switched from Gemini to Claude/)).toBeVisible()
    const reply = await h.sendAndWait(`${TAG}: what exactly did the shell command print earlier in this thread? Reply with only that.`, 300_000)
    expect(reply).toContain('kestrel-5150')
    await shot(l.page, 'agent-switched-to-claude')
  })

  test('a Codex thread: Deny on the card keeps the command from running', async () => {
    test.setTimeout(600_000)
    await h.newSession()
    await pickAgent('codex')
    await h.send(`${TAG}: run this shell command exactly: echo osprey-77 > osprey.txt . If it is not allowed, reply with the single word blocked.`)
    const card = h.id('ask-card').filter({ hasText: /Codex wants to run a command/ })
    await expect(card).toBeVisible({ timeout: 180_000 })
    await shot(l.page, 'agent-codex-card')
    await card.getByTestId('perm-deny').click()
    await h.waitIdle(300_000)
    expect((await h.lastReply()).toLowerCase()).toContain('blocked')
    await expect(h.id('head-model')).toContainText('Codex')
    await shot(l.page, 'agent-codex-denied')
  })
})
