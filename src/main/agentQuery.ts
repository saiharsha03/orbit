// A Codex or Gemini thread as Orbit sees a Claude one: an object with the Agent SDK Query's shape (an async stream of
// SDK messages plus interrupt, setModel, setPermissionMode, ...), so chat.ts runs it through the same loop, queue,
// question cards, phone and status as any thread. Codex is driven through `codex app-server` (JSON-RPC on stdio),
// Gemini through `agy acp` (the Agent Client Protocol on stdio); both ask before commands, and every ask goes through
// the thread's canUseTool, which is the Allow / Deny card. What they say is written to the thread's Claude Code
// transcript (agentCore.ts), so history, search, recap and a switch back to Claude read it like any session.
import { spawn, execFile, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFileSync, closeSync, mkdirSync, openSync, readSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { CanUseTool, ModelInfo, PermissionMode, Query, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { agyExecutable } from './gemini'
import { codexExecutable } from './codex'
import type { Bridge } from './orbitBridge'
import { recordOf, setNative, setSeenBytes } from './agentStore'
import {
  acpMode, acpPick, acpToolCall, acpToolOutput, agentLabel, assistantLine, autoAnswer, codexPolicy, codexToolCall, codexToolEnd,
  handoffText, lastUuid, lineAgent, parseAgyModels, resultLine, shortCommand, transcriptTurns, userLine, type AgentKind, type ToolCall, type ToolEnd, type TranscriptCtx,
} from '../shared/agentCore'

const VERSION = 'orbit-agent-1'

// ---- JSON-RPC 2.0 over a child's stdio, one object per line ----

class Rpc {
  private next = 1
  private waiting = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>()
  private buf = ''
  err = ''
  closed = false
  constructor(public p: ChildProcess, private onNotify: (method: string, params: any) => void, private onRequest: (method: string, params: any) => Promise<any>) {
    p.stdin!.on('error', () => { /* the process ended mid-write: its close says so */ })
    p.stdout!.setEncoding('utf8')
    p.stdout!.on('data', (c: string) => {
      this.buf += c
      let i: number
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i).trim()
        this.buf = this.buf.slice(i + 1)
        if (line.startsWith('{')) this.take(line)
      }
    })
    p.stderr!.on('data', (c) => { this.err = (this.err + String(c)).slice(-4000) })
    const end = (why: string) => {
      if (this.closed) return
      this.closed = true
      for (const w of this.waiting.values()) w.reject(new Error(why))
      this.waiting.clear()
    }
    p.on('error', (e) => end(e.message))
    p.on('close', (code) => end(`exited with code ${code}${this.err.trim() ? `: ${this.err.trim().split('\n').slice(-3).join(' ')}` : ''}`))
  }
  private take(line: string) {
    let m: any
    try { m = JSON.parse(line) } catch { return }
    if (m.id !== undefined && m.method) {
      // a request from the agent (an approval): answered when Orbit has decided
      void this.onRequest(m.method, m.params ?? {}).then(
        (result) => this.write({ jsonrpc: '2.0', id: m.id, result }),
        (e) => this.write({ jsonrpc: '2.0', id: m.id, error: { code: -32603, message: String(e?.message ?? e) } }),
      )
    } else if (m.id !== undefined) {
      const w = this.waiting.get(m.id)
      if (!w) return
      this.waiting.delete(m.id)
      if (m.error) w.reject(new Error(String(m.error.message ?? JSON.stringify(m.error))))
      else w.resolve(m.result)
    } else if (m.method) this.onNotify(m.method, m.params ?? {})
  }
  private write(o: unknown) { if (!this.closed && this.p.stdin!.writable) this.p.stdin!.write(JSON.stringify(o) + '\n') }
  request<T = any>(method: string, params: unknown): Promise<T> {
    if (this.closed) return Promise.reject(new Error('the agent process has ended'))
    const id = this.next++
    return new Promise<T>((resolve, reject) => { this.waiting.set(id, { resolve, reject }); this.write({ jsonrpc: '2.0', id, method, params }) })
  }
  notify(method: string, params?: unknown) { this.write({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) }) }
}

// a process tree on Windows does not end with kill(): taskkill /T takes its children too
function killTree(p: ChildProcess) {
  if (p.exitCode !== null || !p.pid) return
  if (process.platform === 'win32') execFile('taskkill', ['/pid', String(p.pid), '/T', '/F'], { windowsHide: true }, () => {})
  else p.kill()
}

// ---- the transcript, read in slices (it can be hundreds of MB) ----

const fileSize = (p: string): number => { try { return statSync(p).size } catch { return 0 } }
function readBytes(p: string, from: number, to: number): string {
  if (to <= from) return ''
  let fd: number | null = null
  try {
    fd = openSync(p, 'r')
    const buf = Buffer.alloc(to - from)
    const n = readSync(fd, buf, 0, buf.length, from)
    return buf.subarray(0, n).toString('utf8')
  } catch { return '' } finally { if (fd !== null) closeSync(fd) }
}
const tailText = (p: string, bytes: number): string => { const n = fileSize(p); return readBytes(p, Math.max(0, n - bytes), n) }
/** the lines between two byte offsets; a long stretch keeps its first 512 KB and last 4 MB (the handoff fits in far less) */
function sliceLines(p: string, from: number, to: number): string[] {
  const HEAD = 512 * 1024, TAIL = 4 * 1024 * 1024
  const text = to - from <= HEAD + TAIL ? readBytes(p, from, to) : `${readBytes(p, from, from + HEAD)}\n${readBytes(p, to - TAIL, to)}`
  return text.split('\n')
}

// ---- what a turn says, as SDK messages and transcript lines ----

type Out = (m: SDKMessage) => void
type Img = { mediaType: string; data: string }

class TurnWriter {
  private text = ''
  private thinking = ''
  private open = new Set<string>()
  lastText = ''
  constructor(private ctx: TranscriptCtx, private out: Out, private path: string, private parent: { uuid: string | null }) {}
  private line(o: Record<string, unknown>) {
    try { appendFileSync(this.path, JSON.stringify(o) + '\n') } catch { /* the chat still shows it */ }
    this.parent.uuid = String(o.uuid)
  }
  private sdk(o: Record<string, unknown>) { this.out({ parent_tool_use_id: null, session_id: this.ctx.sessionId, uuid: randomUUID(), ...o } as unknown as SDKMessage) }
  private assistant(content: any[], transcript: any[] | null) {
    const id = `msg_orbit_${randomUUID().replace(/-/g, '').slice(0, 20)}`
    const uuid = randomUUID()
    this.sdk({ type: 'assistant', uuid, message: { id, type: 'message', role: 'assistant', model: this.ctx.model || this.ctx.agent, content, stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } })
    if (transcript?.length) this.line(assistantLine(this.ctx, uuid, this.parent.uuid, new Date().toISOString(), transcript, id))
  }
  delta(t: string) {
    if (!t) return
    if (this.thinking) this.flushThinking()
    if (!this.text) this.sdk({ type: 'stream_event', event: { type: 'message_start', message: {} } })
    this.text += t
    this.sdk({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: t } } })
  }
  think(t: string) { if (t) this.thinking += t }
  flushThinking() {
    const t = this.thinking.trim()
    this.thinking = ''
    if (t) this.assistant([{ type: 'thinking', thinking: t, signature: '' }], null) // shown, never written: no signature
  }
  /** the end of a message: its whole text (Codex sends it complete; Gemini only as deltas) */
  flushText(full?: string) {
    this.flushThinking()
    const t = (full ?? this.text).trim()
    this.text = ''
    if (!t) return
    this.lastText = t
    this.assistant([{ type: 'text', text: t }], [{ type: 'text', text: t }])
  }
  toolStart(c: ToolCall) {
    if (this.open.has(c.id)) return
    this.flushText()
    this.open.add(c.id)
    const block = { type: 'tool_use', id: c.id, name: c.name, input: c.input }
    this.assistant([block], [block])
  }
  toolEnd(e: ToolEnd) {
    if (!this.open.has(e.id)) return
    this.open.delete(e.id)
    const uuid = randomUUID()
    this.sdk({ type: 'user', uuid, message: { role: 'user', content: [{ tool_use_id: e.id, type: 'tool_result', content: e.output, is_error: e.isError }] }, ...(e.patch?.length ? { tool_use_result: { structuredPatch: e.patch } } : {}) })
    this.line(resultLine(this.ctx, uuid, this.parent.uuid, new Date().toISOString(), e))
  }
  isOpen(id: string) { return this.open.has(id) }
  /** the turn ended: tools that never reported back end as stopped, so a switch to Claude sees a whole pair */
  close(why: string) {
    this.flushText()
    for (const id of [...this.open]) this.toolEnd({ id, output: why, isError: true })
  }
  note(text: string) { this.sdk({ type: 'system', subtype: 'informational', content: text, level: 'info' }) }
}

export type TurnEnd = { ok: boolean; stopped: boolean; error?: string }
export type Usage = { used: number; size: number }
type Ask = (call: ToolCall, signal: AbortSignal) => Promise<boolean>

interface Driver {
  /** start the agent's own session, or resume it; fresh = it starts with nothing of this thread */
  open(native: string | undefined): Promise<{ id: string; fresh: boolean }>
  turn(text: string, images: Img[], w: TurnWriter, ask: Ask): Promise<TurnEnd>
  interrupt(): Promise<void>
  setMode(mode: string): Promise<void>
  setModel(model: string | undefined): Promise<void>
  setEffort(effort: string | null): void
  models(): Promise<ModelInfo[]>
  usage: Usage | null
  model: string
  readonly dead: boolean // its process ended: the next message starts a new one (and resumes the session)
  close(): void
}

// ---- Codex: codex app-server ----

const codexModel = (m: any): ModelInfo => ({
  value: String(m.model ?? m.id), displayName: String(m.displayName ?? m.model), description: String(m.description ?? ''),
  supportsEffort: (m.supportedReasoningEfforts ?? []).length > 0,
  supportedEffortLevels: (m.supportedReasoningEfforts ?? []).map((e: any) => e.reasoningEffort).filter((e: string) => ['low', 'medium', 'high', 'xhigh', 'max'].includes(e)),
} as ModelInfo)

function codexDriver(cwd: string, o: { model?: string; effort?: string | null; mode: string; mcp: Bridge | null; intro: string }): Driver {
  const bin = codexExecutable()
  if (!bin) throw new Error('Codex is not installed (codex.exe not found). Install the Codex CLI and sign in with `codex login`.')
  const p = spawn(bin, ['app-server'], { cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
  let thread = ''
  let turnId = ''
  let mode = o.mode
  let effort = o.effort ?? null
  let w: TurnWriter | null = null
  let ask: Ask | null = null
  let done: ((e: TurnEnd) => void) | null = null
  let stopping = false
  const items = new Map<string, any>() // started items, for an approval that names only the item
  const ac = new AbortController()
  const d: Driver = {
    usage: null,
    model: o.model ?? '',
    async open(native) {
      await ready
      const policy = codexPolicy(mode)
      const config = o.mcp ? { mcp_servers: { orbit: { command: o.mcp.command, args: o.mcp.args, env: o.mcp.env } } } : undefined
      const common = { cwd, ...policy, ...(d.model ? { model: d.model } : {}), ...(config ? { config } : {}), developerInstructions: o.intro }
      if (native) {
        try {
          const r = await rpc.request('thread/resume', { threadId: native, ...common, excludeTurns: true })
          thread = r.thread.id; d.model = r.model ?? d.model
          return { id: thread, fresh: false }
        } catch { /* gone (deleted, another machine): a new Codex thread with the handoff */ }
      }
      const r = await rpc.request('thread/start', common)
      thread = r.thread.id; d.model = r.model ?? d.model
      return { id: thread, fresh: true }
    },
    turn(text, images, writer, asker) {
      w = writer; ask = asker; stopping = false; turnId = ''
      const input = [{ type: 'text', text, text_elements: [] }, ...images.map((i) => ({ type: 'image', url: `data:${i.mediaType};base64,${i.data}` }))]
      const policy = codexPolicy(mode)
      return new Promise<TurnEnd>((resolve) => {
        done = (e) => { done = null; w = null; ask = null; resolve(e) } // a late notification must not reach the next turn's writer
        rpc.request('turn/start', { threadId: thread, input, approvalPolicy: policy.approvalPolicy, sandboxPolicy: sandboxPolicy(policy.sandbox), ...(d.model ? { model: d.model } : {}), ...(effort ? { effort } : {}) })
          // a Stop that came before Codex named the turn is sent now
          .then((r) => { turnId = r?.turn?.id ?? turnId; if (stopping && turnId) void rpc.request('turn/interrupt', { threadId: thread, turnId }).catch(() => {}) })
          .catch((e) => done?.({ ok: false, stopped: false, error: `Codex could not start the turn: ${e.message}` }))
      })
    },
    async interrupt() { stopping = true; if (thread && turnId) await rpc.request('turn/interrupt', { threadId: thread, turnId }).catch(() => {}) },
    async setMode(m) { mode = m },
    async setModel(m) { d.model = m ?? '' },
    setEffort(e) { effort = e },
    async models() { await ready; const r = await rpc.request('model/list', {}); return (r?.data ?? []).filter((m: any) => !m.hidden).map(codexModel) },
    close() { ac.abort(); killTree(p) },
    get dead() { return rpc.closed },
  }
  const sandboxPolicy = (s: string) => (s === 'danger-full-access' ? { type: 'dangerFullAccess' } : s === 'read-only' ? { type: 'readOnly', networkAccess: false }
    : { type: 'workspaceWrite', writableRoots: [cwd], networkAccess: true, excludeTmpdirEnvVar: false, excludeSlashTmp: false })
  const decide = async (call: ToolCall): Promise<'accept' | 'decline'> => {
    if (autoAnswer(mode, call.name) === 'allow') return 'accept'
    return ask && (await ask(call, ac.signal)) ? 'accept' : 'decline'
  }
  const rpc = new Rpc(p, (method, x) => {
    if (x.threadId && thread && x.threadId !== thread) return
    switch (method) {
      case 'item/agentMessage/delta': w?.delta(String(x.delta ?? '')); break
      case 'item/reasoning/summaryTextDelta': case 'item/reasoning/textDelta': w?.think(String(x.delta ?? '')); break
      case 'item/started': {
        items.set(x.item?.id, x.item)
        const c = codexToolCall(x.item)
        if (c) w?.toolStart(c)
        break
      }
      case 'item/completed': {
        const it = x.item ?? {}
        if (it.type === 'agentMessage') w?.flushText(String(it.text ?? ''))
        else if (it.type === 'reasoning') w?.flushThinking()
        else if (it.type === 'contextCompaction') w?.note('Codex compacted the conversation to free up context')
        else {
          const c = codexToolCall(it)
          if (c && !w?.isOpen(c.id)) w?.toolStart(c)
          const e = codexToolEnd(it)
          if (e) w?.toolEnd(e)
        }
        break
      }
      case 'thread/tokenUsage/updated': {
        const u = x.tokenUsage
        if (u?.modelContextWindow) d.usage = { used: Number(u.last?.inputTokens ?? u.last?.input_tokens ?? u.total?.inputTokens ?? 0), size: u.modelContextWindow }
        break
      }
      case 'error': if (!x.willRetry && x.error?.message) w?.note(`Codex: ${x.error.message}`); break
      case 'turn/completed': {
        const t = x.turn ?? {}
        done?.({ ok: t.status === 'completed', stopped: t.status === 'interrupted' || stopping, ...(t.status === 'failed' ? { error: t.error?.message ?? 'Codex failed' } : {}) })
        break
      }
    }
  }, async (method, x) => {
    if (method === 'item/commandExecution/requestApproval') {
      const call = { id: String(x.itemId ?? randomUUID()), name: 'Bash', input: { command: shortCommand(String(x.command ?? items.get(x.itemId)?.command ?? '')), description: x.reason ?? '' } }
      if (x.kind === 'writeStdin') call.input.command = `(input to a running command) ${call.input.command}`
      return { decision: await decide(call) }
    }
    if (method === 'item/fileChange/requestApproval') {
      const it = items.get(x.itemId)
      const paths = (it?.changes ?? []).map((c: any) => c.path)
      return { decision: await decide({ id: String(x.itemId ?? randomUUID()), name: 'Edit', input: { file_path: paths.join(', ') || x.grantRoot || cwd, ...(x.reason ? { reason: x.reason } : {}) } }) }
    }
    // Codex asks before an MCP tool call this way. Orbit's own tools carry their own checks; another server's call
    // goes to the card like a command
    if (method === 'mcpServer/elicitation/request') {
      if (process.env.HIVE_AGENT_DEBUG) console.log('elicitation', JSON.stringify(x).slice(0, 1500))
      const call = { id: randomUUID(), name: `mcp__${x.serverName ?? 'server'}__${String(x.message ?? 'tool').replace(/\W+/g, '_').slice(0, 40)}`, input: { message: String(x.message ?? '') } }
      const ok = x.serverName === 'orbit' || (await decide(call)) === 'accept'
      return { action: ok ? 'accept' : 'decline', content: ok ? {} : null, _meta: null }
    }
    throw new Error(`${method} is not supported in Orbit`)
  })
  p.on('close', () => done?.({ ok: false, stopped: stopping, error: stopping ? undefined : `Codex stopped: ${rpc.err.trim().split('\n').slice(-2).join(' ') || 'the process ended'}` }))
  const ready = rpc.request('initialize', { clientInfo: { name: 'orbit', title: 'Orbit', version: VERSION }, capabilities: null }).then(() => rpc.notify('initialized'))
  return d
}

// ---- Gemini: agy acp ----

function geminiDriver(cwd: string, o: { model?: string; mode: string; mcp: Bridge | null; intro: string; dirs: string[] }): Driver {
  const bin = agyExecutable()
  if (!bin) throw new Error('The Antigravity CLI (agy) is not installed: see antigravity.google/product/antigravity-cli, then sign in by running agy once.')
  const p = spawn(bin, ['acp', ...o.dirs.flatMap((x) => ['--add-dir', x])], { cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
  let session = ''
  let mode = o.mode
  let w: TurnWriter | null = null
  let ask: Ask | null = null
  let quiet = false // a session/load replays the old conversation: not shown again
  let caps: any = {}
  let list: ModelInfo[] = []
  const ac = new AbortController()
  const mcpServers = o.mcp ? [{ name: 'orbit', command: o.mcp.command, args: o.mcp.args, env: Object.entries(o.mcp.env).map(([name, value]) => ({ name, value })) }] : []
  const takeModels = (r: any) => {
    const m = r?.models
    if (Array.isArray(m?.availableModels)) list = m.availableModels.map((x: any) => ({ value: String(x.modelId), displayName: String(x.name ?? x.modelId), description: '' }) as ModelInfo)
    if (m?.currentModelId && !d.model) d.model = m.currentModelId
  }
  const d: Driver = {
    usage: null,
    model: o.model ?? '',
    async open(native) {
      caps = (await ready)?.agentCapabilities ?? {}
      let fresh = true
      if (native) {
        const sc = caps.sessionCapabilities ?? caps.session_capabilities ?? {}
        try {
          if (sc.resume) { takeModels(await rpc.request('session/resume', { sessionId: native, cwd, mcpServers })); session = native; fresh = false }
        } catch { /* below */ }
        if (fresh && (caps.loadSession || sc.load)) {
          quiet = true
          try { takeModels(await rpc.request('session/load', { sessionId: native, cwd, mcpServers })); session = native; fresh = false } catch { /* a new one */ } finally { quiet = false }
        }
      }
      if (fresh) { const r = await rpc.request('session/new', { cwd, mcpServers }); session = r.sessionId; takeModels(r) }
      await rpc.request('session/set_mode', { sessionId: session, modeId: acpMode(mode) }).catch(() => {})
      if (o.model) await rpc.request('session/set_model', { sessionId: session, modelId: o.model }).then(() => { d.model = o.model! }).catch(() => {})
      return { id: session, fresh }
    },
    async turn(text, images, writer, asker) {
      w = writer; ask = asker
      const prompt = [{ type: 'text', text }, ...images.map((i) => ({ type: 'image', data: i.data, mimeType: i.mediaType }))]
      try {
        const r = await rpc.request('session/prompt', { sessionId: session, prompt })
        const why = String(r?.stopReason ?? 'end_turn')
        return why === 'cancelled' ? { ok: false, stopped: true } : why === 'refusal' ? { ok: false, stopped: false, error: 'Gemini refused to continue.' } : { ok: true, stopped: false }
      } catch (e: any) {
        return { ok: false, stopped: false, error: `Gemini: ${e.message}` }
      } finally { w = null; ask = null }
    },
    async interrupt() { if (session) rpc.notify('session/cancel', { sessionId: session }) },
    async setMode(m) { mode = m; if (session) await rpc.request('session/set_mode', { sessionId: session, modeId: acpMode(m) }).catch(() => {}) },
    async setModel(m) {
      if (!m) return
      if (session) await rpc.request('session/set_model', { sessionId: session, modelId: m })
      d.model = m
    },
    setEffort() { /* Gemini's models carry their effort in the name (Low, Medium, High) */ },
    async models() { return list },
    close() { ac.abort(); killTree(p) },
    get dead() { return rpc.closed },
  }
  const rpc = new Rpc(p, (method, x) => {
    if (method !== 'session/update' || quiet || (session && x.sessionId !== session)) return
    const u = x.update ?? {}
    switch (u.sessionUpdate) {
      case 'agent_message_chunk': if (u.content?.type === 'text') w?.delta(String(u.content.text ?? '')); break
      case 'agent_thought_chunk': if (u.content?.type === 'text') w?.think(String(u.content.text ?? '')); break
      case 'tool_call': case 'tool_call_update': {
        const id = String(u.toolCallId ?? '')
        if (!id || !w) break
        if (!w.isOpen(id) && (u.sessionUpdate === 'tool_call' || u.title || u.kind)) w.toolStart(acpToolCall(u))
        if (u.status === 'completed' || u.status === 'failed') {
          const out = acpToolOutput(u.content)
          const raw = u.rawOutput && typeof u.rawOutput === 'object' ? JSON.stringify(u.rawOutput).slice(0, 4000) : ''
          w.toolEnd({ id, output: out.text || raw || (u.status === 'failed' ? 'failed' : 'done'), isError: u.status === 'failed', ...(out.patch.length ? { patch: out.patch } : {}) })
        }
        break
      }
      case 'usage_update': if (Number(u.size) > 0) d.usage = { used: Number(u.used) || 0, size: Number(u.size) }; break
    }
  }, async (method, x) => {
    if (method === 'session/request_permission') {
      const call = acpToolCall(x.toolCall ?? {})
      const options = x.options ?? []
      const allow = autoAnswer(mode, call.name) === 'allow' || (!!ask && (await ask(call, ac.signal)))
      const id = acpPick(options, allow)
      return id ? { outcome: { outcome: 'selected', optionId: id } } : { outcome: { outcome: 'cancelled' } }
    }
    throw new Error(`${method} is not supported in Orbit`)
  })
  const ready = rpc.request('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: 'orbit', title: 'Orbit', version: VERSION } })
  return d
}

// ---- the Query ----

export type AgentStart = {
  agent: Exclude<AgentKind, 'claude'>
  tabId: string
  cwd: string
  resume?: string // the thread's session (its transcript) to continue
  model?: string
  effort?: string | null
  mode: PermissionMode
  canUseTool: CanUseTool
  mcp: Promise<Bridge | null> // Orbit's tools for it (orbitBridge.ts); null when the bridge could not start
  intro: string // what the agent is told about Orbit, ahead of its first message in a new session of its own
  dirs: string[]
  transcriptPath: (cwd: string, sessionId: string) => string
}

const userText = (c: unknown): string => (typeof c === 'string' ? c : Array.isArray(c) ? c.filter((b: any) => b?.type === 'text').map((b: any) => b.text).join('\n') : '')
const userImages = (c: unknown): Img[] => (Array.isArray(c) ? c.filter((b: any) => b?.type === 'image' && b.source?.type === 'base64').map((b: any) => ({ mediaType: b.source.media_type, data: b.source.data })) : [])

/** a Codex or Gemini thread with the SDK Query's shape; methods it has no answer for fail with a plain message */
export function agentQuery(prompt: AsyncIterable<SDKUserMessage>, o: AgentStart): Query {
  const name = agentLabel(o.agent)
  const queue: SDKMessage[] = []
  let wakeOut: (() => void) | null = null
  let ended = false
  let failure: Error | null = null
  const out: Out = (m) => { queue.push(m); wakeOut?.() }
  const sessionId = o.resume ?? randomUUID()
  const path = o.transcriptPath(o.cwd, sessionId)
  let mode: string = o.mode
  let driver: Driver | null = null
  let started = false
  let busy = false
  let bridge: Bridge | null = null
  let closed = false

  const make = async (): Promise<Driver> => {
    bridge ??= await o.mcp
    if (closed) throw new Error('closed')
    return o.agent === 'codex'
      ? codexDriver(o.cwd, { model: o.model, effort: o.effort, mode, mcp: bridge, intro: o.intro })
      : geminiDriver(o.cwd, { model: o.model, mode, mcp: bridge, intro: o.intro, dirs: o.dirs })
  }

  const ask: (signal: AbortSignal) => Ask = (turnSignal) => async (call, signal) => {
    const both = AbortSignal.any([turnSignal, signal])
    const r = await o.canUseTool(call.name, call.input, { signal: both, toolUseID: call.id } as Parameters<CanUseTool>[2])
    return r?.behavior === 'allow'
  }

  let turnAbort = new AbortController()
  // messages are read as they come: one that arrives while a turn runs (steered in) is answered inside that turn, as
  // Claude does, so the turn's one result covers it
  const inbox: SDKUserMessage[] = []
  let wakeIn: (() => void) | null = null
  let inputDone = false
  const wake = () => (wakeIn as (() => void) | null)?.()
  void (async () => { try { for await (const m of prompt) { inbox.push(m); wake() } } finally { inputDone = true; wake() } })()
  const nextMessage = async (): Promise<SDKUserMessage | null> => {
    while (!inbox.length && !inputDone && !closed) await new Promise<void>((r) => (wakeIn = r))
    wakeIn = null
    return inbox.shift() ?? null
  }

  async function step(m: SDKUserMessage, w: TurnWriter, ctx: TranscriptCtx, parent: { uuid: string | null }): Promise<TurnEnd> {
    const content = m.message?.content
    // the echo the window waits for: the message is taken in (chat.ts marks it seen)
    if (m.uuid) out({ type: 'user', isReplay: true, uuid: m.uuid, message: m.message, parent_tool_use_id: null, session_id: sessionId } as unknown as SDKMessage)
    if (turnAbort.signal.aborted) return { ok: false, stopped: true }
    // the agent's own session: started with the first message, resumed after a restart, a switch back, or a crash
    if (driver?.dead) { driver.close(); driver = null }
    let fresh = false
    if (!driver) {
      driver = await make()
      const r = await driver.open(recordOf(sessionId)?.native?.[o.agent])
      fresh = r.fresh
      setNative(sessionId, o.agent, r.id)
      ctx.model = driver.model || ctx.model
    }
    if (turnAbort.signal.aborted) return { ok: false, stopped: true }
    // what it did not see: the whole thread for a new session of its own, else what other agents did since its last
    // turn (from the byte it had seen; read in slices, a transcript can be hundreds of MB)
    const size = fileSize(path)
    const seen = fresh ? 0 : Math.min(recordOf(sessionId)?.seenBytes?.[o.agent] ?? size, size)
    const since = sliceLines(path, seen, size)
    const others = since.some((l) => { const a = lineAgent(l); return a !== null && a !== o.agent })
    const from = [...new Set(since.map(lineAgent).filter((a): a is AgentKind => !!a && a !== o.agent))].map(agentLabel).join(' and ') || 'another agent'
    const handoff = others ? handoffText(transcriptTurns(since), from, name) : ''
    // Codex has the intro as its developer instructions; agy is told in its first message
    const sent = [fresh && o.agent === 'gemini' ? o.intro : '', handoff, userText(content)].filter(Boolean).join('\n\n')
    // the user's message goes in as typed (the intro and handoff are for the agent only)
    const uuid = randomUUID()
    try { appendFileSync(path, JSON.stringify(userLine(ctx, uuid, parent.uuid, new Date().toISOString(), content)) + '\n'); parent.uuid = uuid } catch { /* shown anyway */ }
    if (handoff) w.note(`${name} took over this thread and was given the conversation so far`)
    return driver.turn(sent, userImages(content), w, ask(turnAbort.signal))
  }

  async function run() {
    for (;;) {
      const first = await nextMessage()
      if (!first || closed) return
      if (!started) {
        started = true
        mkdirSync(dirname(path), { recursive: true })
        out({ type: 'system', subtype: 'init', session_id: sessionId, cwd: o.cwd, model: o.model ?? '', permissionMode: mode, tools: [], mcp_servers: [{ name: 'orbit', status: 'connected' }], slash_commands: [], apiKeySource: 'none', claude_code_version: VERSION, output_style: 'default', agents: [], skills: [], plugins: [], uuid: randomUUID(), hive_agent: o.agent } as unknown as SDKMessage)
      }
      const t0 = Date.now()
      busy = true
      turnAbort = new AbortController()
      const parent = { uuid: lastUuid(tailText(path, 256 * 1024)) }
      const ctx: TranscriptCtx = { sessionId, cwd: o.cwd, agent: o.agent, model: driver?.model ?? o.model ?? '', version: VERSION }
      const w = new TurnWriter(ctx, out, path, parent)
      let end: TurnEnd = { ok: true, stopped: false }
      // the message, then any steered in meanwhile (after a Stop too: that is how Send now reaches the agent)
      for (let m: SDKUserMessage | undefined = first; m; m = inbox.shift()) {
        if (end.stopped && m !== first) turnAbort = new AbortController()
        try { end = await step(m, w, ctx, parent) } catch (e: any) { end = { ok: false, stopped: false, error: String(e?.message ?? e) } }
        w.close(end.stopped ? 'Stopped' : 'The turn ended before this finished')
        if (!end.ok && !end.stopped) break
      }
      busy = false
      setSeenBytes(sessionId, o.agent, fileSize(path))
      const u = driver?.usage
      out({
        type: 'result', subtype: end.ok || end.stopped ? 'success' : 'error_during_execution', is_error: !end.ok && !end.stopped,
        result: end.ok ? w.lastText : end.error ?? '', ...(end.ok || end.stopped ? {} : { errors: [end.error ?? `${name} failed`] }),
        duration_ms: Date.now() - t0, duration_api_ms: 0, num_turns: 1, session_id: sessionId, total_cost_usd: 0,
        usage: { input_tokens: u?.used ?? 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, modelUsage: {}, permission_denials: [], uuid: randomUUID(),
      } as unknown as SDKMessage)
    }
  }
  void run().catch((e) => { failure = e instanceof Error ? e : new Error(String(e)) }).finally(() => { ended = true; driver?.close(); wakeOut?.() })

  async function* stream(): AsyncGenerator<SDKMessage, void> {
    for (;;) {
      while (queue.length) yield queue.shift()!
      if (ended) { if (failure) throw failure; return }
      await new Promise<void>((r) => (wakeOut = r))
      wakeOut = null
    }
  }
  const gen = stream()
  const unsupported = (what: string) => () => Promise.reject(new Error(`${what} is a Claude feature; this is a ${name} thread`))
  const q = {
    [Symbol.asyncIterator]: () => gen,
    next: (...a: [] | [unknown]) => gen.next(...a),
    return: (v: void) => gen.return(v),
    throw: (e: unknown) => gen.throw(e),
    async interrupt() { turnAbort.abort(); await driver?.interrupt(); return undefined },
    async setPermissionMode(m: PermissionMode) { mode = m; await driver?.setMode(m); return undefined },
    async setModel(m?: string) { if (driver) await driver.setModel(m); else o.model = m },
    async setMaxThinkingTokens() {},
    async applyFlagSettings(s: { effortLevel?: string | null }) { if (s && 'effortLevel' in s) { o.effort = s.effortLevel ?? null; driver?.setEffort(o.effort) } },
    async supportedModels() { return driver ? driver.models() : agentModels(o.agent) },
    async supportedCommands() { return [] },
    async supportedAgents() { return [] },
    async mcpServerStatus() { return bridge ? [{ name: 'orbit', status: 'connected', scope: 'orbit' }] : [] },
    async getContextUsage() { const u = driver?.usage; return { totalTokens: u?.used ?? 0, maxTokens: u?.size ?? 0 } },
    async backgroundTasks() { return [] },
    async stopTask() {},
    async accountInfo() { return {} },
    async initializationResult() { return {} },
    close() { closed = true; ended = true; turnAbort.abort(); driver?.close(); driver = null; bridge?.close(); void o.mcp.then((b) => b?.close()); wakeOut?.(); wakeIn?.() },
    rewindFiles: unsupported('Rewind'),
    toggleMcpServer: unsupported('Switching MCP servers'),
    reconnectMcpServer: unsupported('Reconnecting MCP servers'),
    get busy() { return busy },
  }
  return new Proxy(q, { get: (t, k) => (k in t ? (t as any)[k] : typeof k === 'string' ? unsupported(k) : undefined) }) as unknown as Query
}

// ---- model lists before a thread starts ----

const lists = new Map<AgentKind, Promise<ModelInfo[]>>()
/** the agent's models, asked once per run of Orbit (a short-lived process in an empty folder) */
export function agentModels(agent: AgentKind): Promise<ModelInfo[]> {
  if (agent === 'claude') return Promise.resolve([])
  let p = lists.get(agent)
  if (!p) {
    p = (async () => {
      // `agy models` prints "<id>\t<name>" per line and starts no conversation
      if (agent === 'gemini') {
        const bin = agyExecutable()
        if (!bin) throw new Error('agy is not installed')
        const text = await new Promise<string>((resolve, reject) => execFile(bin, ['models'], { windowsHide: true, timeout: 30_000 }, (e, so) => (e ? reject(e) : resolve(String(so)))))
        return parseAgyModels(text)
      }
      const dir = join(tmpdir(), 'orbit-agent-models')
      mkdirSync(dir, { recursive: true })
      const d = codexDriver(dir, { mode: 'plan', mcp: null, intro: '' })
      try {
        return await Promise.race([d.models(), new Promise<never>((_r, rej) => setTimeout(() => rej(new Error('slow')), 30_000))])
      } finally { d.close() }
    })()
    p.catch(() => lists.delete(agent))
    lists.set(agent, p)
  }
  return p
}
