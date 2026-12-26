// A thread's files for the phone: the ones Claude showed you and the ones it wrote. The phone can read only these. A
// path it asks for is looked up in this list here, on the computer, so it can never name any other file.
import { open, stat } from 'node:fs/promises'
import { basename, resolve } from 'node:path'
import { loadHistory, type Item } from './history'

export type PhoneFile = { path: string; name: string; size: number; at: number; shown: boolean } // at = last changed (ms)
export type PhonePiece = { name: string; size: number; at: number; offset: number; data: string } // data = base64

const LIST = 100
const MAX_BYTES = 100 * 1024 * 1024
// base64 here and again when sealed: 750 kB becomes 1.3 MB, under the relay's 2 MB frame
export const PIECE = 750_000

const keyOf = (path: string): string => (process.platform === 'win32' ? path.toLowerCase() : path)

// every file the thread showed or wrote, the latest first, each once
export function filesOf(items: Item[], cwd: string): { path: string; shown: boolean }[] {
  const out = new Map<string, { path: string; shown: boolean }>()
  for (const it of items) {
    const shown = it.kind === 'show'
    const wrote = it.kind === 'tool' && it.status !== 'error' && /^(Write|Edit|MultiEdit|NotebookEdit)$/.test(it.name)
    const raw = it.kind === 'show' ? it.path : wrote ? (it.input?.file_path ?? it.input?.notebook_path) : undefined
    if (typeof raw !== 'string' || !raw.trim()) continue
    const path = resolve(cwd, raw)
    const had = out.get(keyOf(path))
    out.delete(keyOf(path))
    out.set(keyOf(path), { path, shown: shown || !!had?.shown })
  }
  return [...out.values()].reverse()
}

// what each thread's list held when it was last read, so a download does not read the whole transcript for every piece
const allowed = new Map<string, Set<string>>()
async function read(transcript: string, cwd: string, load: typeof loadHistory) {
  const files = filesOf(await load(transcript), cwd)
  allowed.delete(transcript)
  allowed.set(transcript, new Set(files.map((f) => keyOf(f.path))))
  if (allowed.size > 8) allowed.delete(allowed.keys().next().value as string)
  return files
}

// the files still there, the latest first
export async function threadFiles(transcript: string, cwd: string, load = loadHistory): Promise<PhoneFile[]> {
  const out: PhoneFile[] = []
  for (const f of await read(transcript, cwd, load)) {
    if (out.length === LIST) break
    const s = await stat(f.path).catch(() => null)
    if (s?.isFile()) out.push({ ...f, name: basename(f.path), size: s.size, at: Math.round(s.mtimeMs) })
  }
  return out
}

// One piece of a file from `offset` on. at: the file's time in the first piece; a file that changed since is refused,
// or the phone would join two versions.
export async function threadFilePiece(transcript: string, cwd: string, path: string, offset: number, at = 0, load = loadHistory): Promise<PhonePiece> {
  const full = resolve(cwd, path)
  if (!path || (!allowed.get(transcript)?.has(keyOf(full)) && !(await read(transcript, cwd, load)).some((f) => keyOf(f.path) === keyOf(full)))) throw new Error('That file is not one of this thread’s files')
  const fh = await open(full, 'r').catch(() => null)
  if (!fh) throw new Error('That file is no longer on the computer')
  try {
    const s = await fh.stat()
    if (!s.isFile()) throw new Error('That is not a file')
    if (s.size > MAX_BYTES) throw new Error('That file is too big for the phone (up to 100 MB)')
    const changed = Math.round(s.mtimeMs)
    if (at && at !== changed) throw new Error('The file changed on the computer while it was downloading. Try again.')
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > s.size) throw new Error('That part of the file does not exist')
    const buf = Buffer.alloc(Math.min(PIECE, s.size - offset))
    let got = 0
    while (got < buf.length) {
      const { bytesRead } = await fh.read(buf, got, buf.length - got, offset + got)
      if (!bytesRead) throw new Error('The file changed on the computer while it was downloading. Try again.')
      got += bytesRead
    }
    return { name: basename(full), size: s.size, at: changed, offset, data: buf.toString('base64') }
  } finally {
    await fh.close()
  }
}
