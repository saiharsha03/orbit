// Orbit's own tools (mcp__orbit__*) for Codex and Gemini threads. A Claude thread gets them in-process
// (createSdkMcpServer); the other agents start MCP servers as child processes over stdio, so each of their threads
// gets a tiny bridge: Orbit's own executable run as Node, which posts every line it reads to a loopback HTTP endpoint
// with a secret per thread, where the thread's same MCP server answers. Same tools, same handlers, same checks.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { randomBytes } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { dataDir } from './testMode'

// the MCP server's side of a connection (the SDK's Transport, kept to what McpServer uses)
type Msg = { jsonrpc: '2.0'; id?: string | number; method?: string; result?: unknown; error?: unknown; params?: unknown }
type Conn = {
  start: () => Promise<void>; send: (m: Msg) => Promise<void>; close: () => Promise<void>
  onmessage?: (m: Msg, extra?: unknown) => void; onclose?: () => void; onerror?: (e: Error) => void
  waiting: Map<string | number, (m: Msg) => void>
}
const conns = new Map<string, Conn>()
let server: Server | null = null
let port = 0

const BRIDGE = `// written by Orbit at each start: one agent thread's link to Orbit's tools (see orbitBridge.ts)
const url = process.argv[2]
let buf = ''
const out = (s) => process.stdout.write(s + '\\n')
async function post(line) {
  let id
  try { id = JSON.parse(line).id } catch { return }
  try {
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: line })
    const t = (await r.text()).trim()
    if (t) out(t)
    else if (!r.ok && id !== undefined) throw new Error('HTTP ' + r.status)
  } catch (e) {
    if (id !== undefined) out(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32603, message: 'Orbit is not reachable: ' + (e && e.message) } }))
  }
}
process.stdin.on('data', (c) => { buf += c; let i; while ((i = buf.indexOf('\\n')) >= 0) { const l = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (l) void post(l) } })
process.stdin.on('end', () => process.exit(0))
`
let bridgePath = ''
function bridgeFile(): string {
  if (bridgePath) return bridgePath
  const dir = join(dataDir(), 'hive')
  mkdirSync(dir, { recursive: true })
  bridgePath = join(dir, 'orbit-mcp-bridge.cjs')
  writeFileSync(bridgePath, BRIDGE)
  return bridgePath
}

function body(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let s = ''
    req.setEncoding('utf8')
    req.on('data', (c) => { s += c; if (s.length > 20_000_000) { reject(new Error('too large')); req.destroy() } })
    req.on('end', () => resolve(s))
    req.on('error', reject)
  })
}

function giveUp(c: Conn): void {
  for (const [id, w] of c.waiting) w({ jsonrpc: '2.0', id, error: { code: -32603, message: 'Orbit closed this connection' } })
  c.waiting.clear()
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const token = /^\/mcp\/([0-9a-f]{48})$/.exec(req.url ?? '')?.[1]
  const c = token ? conns.get(token) : undefined
  if (req.method !== 'POST' || !c) { res.writeHead(404).end(); return }
  let msgs: Msg[]
  let batch: boolean
  try {
    const v = JSON.parse(await body(req))
    batch = Array.isArray(v)
    msgs = batch ? v : [v]
  } catch { res.writeHead(400).end(); return }
  // a new bridge process (the agent restarted) counts its ids from the start again: what the old one waited for is gone
  if (msgs.some((m) => m?.method === 'initialize')) giveUp(c)
  const ids = msgs.filter((m) => m && m.method && m.id !== undefined).map((m) => m.id!)
  const answers = ids.map((id) => new Promise<Msg>((resolve) => c.waiting.set(id, resolve)))
  res.on('close', () => { if (!res.writableEnded) for (const id of ids) c.waiting.delete(id) }) // the bridge hung up
  for (const m of msgs) c.onmessage?.(m)
  if (!answers.length) { res.writeHead(202).end(); return }
  const got = await Promise.all(answers)
  if (!res.destroyed) res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(batch ? got : got[0]))
}

async function listen(): Promise<number> {
  if (server) return port
  server = createServer((req, res) => { void handle(req, res).catch(() => { if (!res.headersSent) res.writeHead(500).end() }) })
  server.requestTimeout = 0 // wait_for_thread and the like can take many minutes
  await new Promise<void>((resolve, reject) => { server!.once('error', reject); server!.listen(0, '127.0.0.1', () => resolve()) })
  port = (server.address() as { port: number }).port
  return port
}

export type Bridge = { command: string; args: string[]; env: Record<string, string>; close: () => void }

/** connect a thread's MCP server (the instance createSdkMcpServer made) and give the stdio command an agent starts */
export async function bridgeFor(instance: { connect: (t: unknown) => Promise<void>; close?: () => Promise<void> }): Promise<Bridge> {
  const p = await listen()
  const token = randomBytes(24).toString('hex')
  const c: Conn = {
    waiting: new Map(),
    start: async () => {},
    send: async (m) => {
      if (m.id === undefined || m.method) return // a request or notification from the server: no agent asks for these
      const w = c.waiting.get(m.id)
      if (w) { c.waiting.delete(m.id); w(m) }
    },
    close: async () => { conns.delete(token); giveUp(c); c.onclose?.() },
  }
  conns.set(token, c)
  await instance.connect(c)
  return {
    command: process.execPath,
    args: [bridgeFile(), `http://127.0.0.1:${p}/mcp/${token}`],
    env: { ELECTRON_RUN_AS_NODE: '1' },
    close: () => { conns.delete(token); giveUp(c); void instance.close?.().catch(() => {}) },
  }
}
