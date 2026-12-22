// What Orbit keeps of its own windows: Orbie's place was once saved under a name with no file, so it was lost
import { afterAll, beforeAll, test } from 'vitest'
import assert from 'node:assert/strict'
import { tempDir } from '../support/tools'

const tmp = tempDir('ui-store')
const before = process.env.HIVE_DATA_DIR
beforeAll(() => { process.env.HIVE_DATA_DIR = tmp.dir })
afterAll(() => { if (before === undefined) delete process.env.HIVE_DATA_DIR; else process.env.HIVE_DATA_DIR = before; tmp.cleanup() })

test("Orbie's place, and every other part, is there again after a save", async () => {
  const { uiLoad, uiSave } = await import('../../src/main/uiStore')
  for (const name of ['companion', 'threads', 'prefs', 'restore']) {
    uiSave(name, { right: 900, bottom: 500 })
    assert.deepEqual(uiLoad(name), { right: 900, bottom: 500 }, name)
  }
})
