// A thread's recent transcript for the phone, read again only when the file has changed. The phone asks for an open
// thread every few seconds, and parsing a long transcript blocks Orbit while it runs.
import { stat } from 'node:fs/promises'
import { loadRecentHistory } from './history'

type History = Awaited<ReturnType<typeof loadRecentHistory>>
type Kept = { key: string; at: number; result: Promise<History> }

const KEEP = 8
const kept = new Map<string, Kept>()

// maxAgeMs: how old a reading may be although the file has changed since (0 = never older than the file)
export async function phoneHistory(path: string, opts: { bytes?: number; minItems?: number; maxAgeMs?: number } = {}, load = loadRecentHistory, now = Date.now()): Promise<History> {
  const slot = `${path}|${opts.bytes ?? ''}|${opts.minItems ?? ''}`
  const s = await stat(path).catch(() => null)
  const key = s ? `${s.size}:${s.mtimeMs}` : 'none'
  const had = kept.get(slot)
  if (had && (had.key === key || now - had.at < (opts.maxAgeMs ?? 0))) return had.result
  const result = load(path, opts.bytes, opts.minItems)
  kept.delete(slot)
  kept.set(slot, { key, at: now, result })
  result.catch(() => { if (kept.get(slot)?.result === result) kept.delete(slot) })
  if (kept.size > KEEP) kept.delete(kept.keys().next().value as string)
  return result
}
