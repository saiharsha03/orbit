// Claude Code's Artifacts tools reach an Orbit thread (artifactEnv.ts): one real Haiku turn names the tools it has.
import { expect, test } from '@playwright/test'
import { close, launch, shot, TAG, type Launched } from './harness'
import { Orbit } from './hive'

test.describe.serial('artifacts', () => {
  let l: Launched
  let h: Orbit
  test.beforeAll(async () => { l = await launch(); h = new Orbit(l.page) })
  test.afterAll(async () => { await close(l) })

  test('a new thread has the Artifacts upload_asset tool', async () => {
    await h.newSession()
    await h.pickHaiku(false)
    const reply = await h.sendAndWait(`${TAG}: Look at your tool list, including deferred tools. Is there a tool whose name ends in upload_asset? Answer with that exact full tool name, or the word NONE. Nothing else.`)
    expect(reply).toMatch(/claude-artifacts__upload_asset/)
    await shot(l.page, 'artifacts-tool')
  })
})
