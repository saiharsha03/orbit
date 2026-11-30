// Rename a sidebar thread from its menu, and close a pinned one: the name is stored like /rename and survives a
// relaunch, and the closed thread leaves Pinned. Uses the fifth seeded thread, which 03-threads does not touch.
import { expect, test } from '@playwright/test'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { close, DATA, launch, PROJECTS, shot, type Launched } from './harness'
import { Orbit } from './hive'

test('rename a thread from its menu; closing a pinned thread unpins it', async () => {
  let l: Launched = await launch()
  let h = new Orbit(l.page)
  await h.open('sessions')
  const row = h.rows().filter({ hasText: 'Draft release notes for demo' })
  await expect(row).toBeVisible({ timeout: 60_000 })
  const id = (await row.getAttribute('data-id'))!

  await h.threadAction(id, /^Rename$/)
  const input = h.id('threadmenu-rename-input')
  await expect(input).toHaveValue('Draft release notes for demo')
  await input.fill('Release notes v2')
  await input.press('Enter')
  await expect(h.row(id)).toContainText('Release notes v2', { timeout: 15_000 })
  const folder = readdirSync(PROJECTS).map((f) => join(PROJECTS, f)).find((f) => readdirSync(f).includes(`${id}.jsonl`))!
  expect(readFileSync(join(folder, `${id}.jsonl`), 'utf8')).toContain('"customTitle":"Release notes v2"')

  await h.threadAction(id, /^Pin$/)
  await expect(h.section('pinned').locator(`[data-id="${id}"]`)).toBeVisible()
  await h.threadAction(id, /^Close$/)
  await expect(h.section('pinned').locator(`[data-id="${id}"]`)).toHaveCount(0)
  const saved = JSON.parse(readFileSync(join(DATA, 'hive-threads.json'), 'utf8'))
  expect(saved[id]?.closedAt).toBeTruthy()
  expect(saved[id]?.pinned).toBeUndefined()
  await shot(l.page, 'thread-renamed-closed')

  await close(l)
  l = await launch()
  h = new Orbit(l.page)
  await h.open('sessions')
  await h.unfold('closed')
  await expect(h.section('closed').locator(`[data-id="${id}"]`)).toContainText('Release notes v2', { timeout: 60_000 })
  await close(l)
})
