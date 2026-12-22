// The phone's reading of a transcript: parsed again only when the file changed (or the kept one is too old)
import { afterAll, test } from 'vitest'
import assert from 'node:assert/strict'
import { appendFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { phoneHistory } from '../../src/main/phoneHistory'
import { linkDead, retryWait } from '../../src/main/mobile'
import { tempDir } from '../support/tools'

const tmp = tempDir('phone-history')
afterAll(() => tmp.cleanup())

test('an unchanged transcript is parsed once, a changed one again, and maxAge keeps the old reading for a while', async () => {
  const file = path.join(tmp.dir, 'a.jsonl')
  writeFileSync(file, 'one\n')
  let reads = 0
  const load = async () => { reads += 1; return { items: [], more: false } }
  await phoneHistory(file, {}, load, 0)
  await phoneHistory(file, {}, load, 10)
  assert.equal(reads, 1)
  appendFileSync(file, 'two\n')
  await phoneHistory(file, {}, load, 20)
  assert.equal(reads, 2)
  const slow = { bytes: 10, minItems: 5, maxAgeMs: 60_000 }
  await phoneHistory(file, slow, load, 100) // another depth is another reading
  appendFileSync(file, 'three\n')
  await phoneHistory(file, slow, load, 50_000)
  assert.equal(reads, 3)
  await phoneHistory(file, slow, load, 61_000)
  assert.equal(reads, 4)
})

test('a failed reading is not kept', async () => {
  const file = path.join(tmp.dir, 'b.jsonl')
  writeFileSync(file, 'x')
  await assert.rejects(phoneHistory(file, {}, async () => { throw new Error('busy') }))
  assert.deepEqual(await phoneHistory(file, {}, async () => ({ items: [], more: true })), { items: [], more: true })
})

test('the link: dead after two missed relay pings, tried again quickly, slowly when another Orbit took its place', () => {
  assert.equal(linkDead(0, 60_000), false)
  assert.equal(linkDead(0, 76_000), true)
  assert.deepEqual([0, 1, 2, 9].map((n) => retryWait(n)), [1000, 2000, 4000, 30_000])
  assert.equal(retryWait(0, 4000), 15_000)
})
