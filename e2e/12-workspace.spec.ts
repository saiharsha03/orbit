import { expect, test } from '@playwright/test'
import { join } from 'node:path'
import { close, launch, RUN } from './harness'

test('thread starters, activity filter and project context', async () => {
  const l = await launch({ data: join(RUN, 'workspace-ui') })
  const p = l.page
  try {
    await p.getByTestId('top-new').click()
    await p.getByRole('button', { name: 'Explore project', exact: true }).click()
    await expect(p.getByTestId('composer')).toHaveValue(/^Walk me through/)
    await expect(p.getByTestId('working')).toHaveCount(0)
    await p.getByTestId('activity-filter').click()
    await expect(p.getByTestId('section-recent')).toHaveCount(0)
    await p.getByRole('button', { name: 'Show all threads' }).click()
    await p.getByTestId('threads-group-project').click()
    await p.getByRole('button', { name: 'New thread in demo', exact: true }).click()
    await expect(p.getByTestId('new-thread-folder')).toHaveText('demo')
    await p.getByTestId('abar-more').click()
    await expect(p.getByTestId('abar-scheduled')).toBeVisible()
  } finally {
    await close(l)
  }
})
