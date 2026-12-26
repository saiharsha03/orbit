// the files a phone may list and read: only the thread's own, in pieces, never a mix of two versions
import { afterAll, test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { PIECE, filesOf, threadFilePiece, threadFiles } from '../../src/main/phoneFiles'
import type { Item } from '../../src/main/history'

const dir = mkdtempSync(join(tmpdir(), 'orbit-files-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))
const tool = (name: string, file_path: string, status: 'done' | 'error' = 'done'): Item => ({ kind: 'tool', id: name + file_path, name, input: { file_path }, status })
const load = (items: Item[]) => async () => items

test('filesOf: shown and written files, latest first, once each; read or failed ones are not listed', () => {
  const got = filesOf([
    tool('Write', join(dir, 'a.md')), tool('Read', join(dir, 'secret.txt')), tool('Write', join(dir, 'failed.txt'), 'error'),
    tool('Edit', join(dir, 'b.ts')), { kind: 'show', path: join(dir, 'a.md') }, tool('Edit', 'rel.txt'), { kind: 'show', path: undefined as never },
  ], dir)
  assert.deepEqual(got, [{ path: join(dir, 'rel.txt'), shown: false }, { path: join(dir, 'a.md'), shown: true }, { path: join(dir, 'b.ts'), shown: false }])
})

test('threadFiles lists only what is still a file, with its size', async () => {
  writeFileSync(join(dir, 'here.md'), 'hello')
  const got = await threadFiles('t-list', dir, load([tool('Write', join(dir, 'here.md')), tool('Write', join(dir, 'gone.md')), { kind: 'show', path: dir }]))
  assert.deepEqual(got.map((f) => [f.name, f.size, f.shown]), [['here.md', 5, false]])
})

test('a file arrives whole in pieces that fit the relay; an empty one is one empty piece', async () => {
  const bytes = randomBytes(PIECE * 2 + 17)
  const path = join(dir, 'big.bin')
  writeFileSync(path, bytes)
  writeFileSync(join(dir, 'empty.txt'), '')
  const l = load([tool('Write', path), tool('Write', join(dir, 'empty.txt'))])
  const parts: Buffer[] = []
  for (let offset = 0, at = 0; ;) {
    const p = await threadFilePiece('t-big', dir, path, offset, at, l)
    assert.ok((JSON.stringify(p).length * 4) / 3 < 1_900_000)
    parts.push(Buffer.from(p.data, 'base64'))
    offset += parts.at(-1)!.length
    at = p.at
    if (offset >= p.size) break
  }
  assert.equal(parts.length, 3)
  assert.ok(Buffer.concat(parts).equals(bytes))
  const e = await threadFilePiece('t-big', dir, join(dir, 'empty.txt'), 0, 0, l)
  assert.deepEqual([e.size, e.data], [0, ''])
})

test('any other path is refused, also by a detour; so are a changed file and a bad offset', async () => {
  const path = join(dir, 'mine.txt')
  writeFileSync(path, 'mine')
  writeFileSync(join(dir, 'secret.txt'), 'secret')
  const l = load([tool('Write', path), tool('Read', join(dir, 'secret.txt'))])
  for (const p of [join(dir, 'secret.txt'), `${path}/../secret.txt`, 'secret.txt', '', dir]) await assert.rejects(threadFilePiece('t-x', dir, p, 0, 0, l), /not one of this thread/)
  const { at } = await threadFilePiece('t-x', dir, path, 0, 0, l)
  await assert.rejects(threadFilePiece('t-x', dir, path, 99, at, l), /does not exist/)
  await assert.rejects(threadFilePiece('t-x', dir, path, NaN, at, l), /does not exist/)
  utimesSync(path, new Date(), new Date(Date.now() + 60_000))
  await assert.rejects(threadFilePiece('t-x', dir, path, 1, at, l), /changed on the computer/)
  rmSync(path)
  await assert.rejects(threadFilePiece('t-x', dir, path, 0, 0, l), /no longer on the computer/)
})

test('a file shown after the list was read can be opened at once', async () => {
  const path = join(dir, 'later.txt')
  writeFileSync(path, 'x')
  await threadFiles('t-later', dir, load([]))
  assert.equal((await threadFilePiece('t-later', dir, path, 0, 0, load([{ kind: 'show', path }]))).size, 1)
})
