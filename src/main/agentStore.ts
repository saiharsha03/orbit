// Which agent drives each thread, and each agent's own session in it, kept in ~/.orbit/hive-agent-threads.json so a
// Codex or Gemini thread resumes on its agent after a restart. Keyed by the thread's session id (the transcript's).
// A thread nobody recorded is a Claude thread, which is every thread from before 6.0.
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { dataDir } from './testMode'
import { isAgent, type AgentKind } from '../shared/agentCore'

const FILE = () => join(dataDir(), 'hive-agent-threads.json')

export type AgentRec = {
  agent: AgentKind
  model?: string
  native?: Partial<Record<AgentKind, string>> // codex: its thread id, gemini: its ACP session id
  seenBytes?: Partial<Record<AgentKind, number>> // transcript size when that agent last finished a turn here (the handoff starts after)
}
let cache: Record<string, AgentRec> | null = null

function all(): Record<string, AgentRec> {
  if (cache) return cache
  try {
    const v = JSON.parse(readFileSync(FILE(), 'utf8'))
    cache = v && typeof v === 'object' && !Array.isArray(v) ? v : {}
  } catch { cache = {} }
  return cache!
}
function save(): void {
  const tmp = `${FILE()}.hive-tmp`
  writeFileSync(tmp, JSON.stringify(all(), null, 2) + '\n')
  renameSync(tmp, FILE())
}

// the agent picked for a tab that has no session yet, or picked to take over at the next message
const pending = new Map<string, { agent: AgentKind; model?: string }>()

export const recordOf = (sessionId: string | null | undefined): AgentRec | null => (sessionId ? all()[sessionId] ?? null : null)

/** the agent the tab's next process runs: a pick waiting for it, else the session's own, else Claude */
export function agentFor(tabId: string, sessionId?: string | null): AgentKind {
  return pending.get(tabId)?.agent ?? recordOf(sessionId)?.agent ?? 'claude'
}
export const pendingModel = (tabId: string): string | undefined => pending.get(tabId)?.model

/** a pick in the window: kept for the tab until its process starts, and on the session at once when there is one */
export function pickAgent(tabId: string, sessionId: string | null, agent: AgentKind, model?: string): void {
  if (!isAgent(agent)) throw new Error(`Unknown agent: ${agent}`)
  pending.set(tabId, { agent, ...(model ? { model } : {}) })
  if (sessionId) setAgent(sessionId, agent, model)
}
/** the tab's process started on its pick: the pick moves onto the session */
export function startedOn(tabId: string, sessionId: string, agent: AgentKind): void {
  const p = pending.get(tabId)
  pending.delete(tabId)
  if (agent === 'claude' && !recordOf(sessionId)) return // a plain Claude thread is not recorded
  setAgent(sessionId, agent, p?.model)
}
export const forgetTab = (tabId: string) => { pending.delete(tabId) }

export function setAgent(sessionId: string, agent: AgentKind, model?: string): void {
  const r = all()[sessionId] ?? { agent }
  all()[sessionId] = { ...r, agent, ...(model ? { model } : {}) }
  save()
}
export function setNative(sessionId: string, agent: AgentKind, id: string): void {
  const r = all()[sessionId] ?? { agent }
  all()[sessionId] = { ...r, native: { ...r.native, [agent]: id } }
  save()
}
export function setSeenBytes(sessionId: string, agent: AgentKind, bytes: number): void {
  const r = all()[sessionId] ?? { agent }
  all()[sessionId] = { ...r, seenBytes: { ...r.seenBytes, [agent]: bytes } }
  save()
}
/** for tests: read the file again */
export const resetAgentStore = () => { cache = null; pending.clear() }
