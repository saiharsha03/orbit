// Any agent as a thread's main model: the pure part. Codex (`codex app-server`) and Gemini (`agy acp`) threads are
// driven in main/agentQuery.ts; what they say is turned here into the same messages a Claude thread sends (assistant
// text and tool calls, tool results, the end of a turn), so the window, the phone and the status bar read one shape.
// Their conversation is written into a Claude Code transcript, so history, search, recap and a switch back to Claude
// read it as any other session.

export const AGENTS = ['claude', 'codex', 'gemini'] as const
export type AgentKind = (typeof AGENTS)[number]
export const isAgent = (v: unknown): v is AgentKind => typeof v === 'string' && (AGENTS as readonly string[]).includes(v)
export const agentLabel = (a: AgentKind): string => (a === 'codex' ? 'Codex' : a === 'gemini' ? 'Gemini' : 'Claude')

// ---- diffs ----

export type PatchHunk = { oldStart: number; oldLines: number; newStart: number; newLines: number; lines: string[] }

/** a unified diff (git or plain) as Claude Code's structuredPatch: hunks with real line numbers; [] when it has none */
export function patchFromDiff(diff: string): PatchHunk[] {
  const out: PatchHunk[] = []
  let cur: PatchHunk | null = null
  for (const line of String(diff ?? '').split(/\r?\n/)) {
    const h = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line)
    if (h) {
      cur = { oldStart: +h[1], oldLines: h[2] === undefined ? 1 : +h[2], newStart: +h[3], newLines: h[4] === undefined ? 1 : +h[4], lines: [] }
      out.push(cur)
      continue
    }
    if (!cur || line.startsWith('\\')) continue
    if (line.startsWith('+++') || line.startsWith('---')) continue
    if (line[0] === '+' || line[0] === '-' || line[0] === ' ') cur.lines.push(line)
    else if (line === '') cur.lines.push(' ')
  }
  return out.filter((h) => h.lines.length)
}

/** a whole new file's text as a structuredPatch (Gemini's edit diffs come as old / new text) */
export function patchFromTexts(oldText: string | null | undefined, newText: string): PatchHunk[] {
  const a = oldText ? oldText.split(/\r?\n/) : []
  const b = newText.split(/\r?\n/)
  if (!a.length) return b.length ? [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: b.length, lines: b.map((l) => `+${l}`) }] : []
  // a simple trim of the common start and end: enough to show what changed without a diff library
  let s = 0
  while (s < a.length && s < b.length && a[s] === b[s]) s++
  let e = 0
  while (e < a.length - s && e < b.length - s && a[a.length - 1 - e] === b[b.length - 1 - e]) e++
  const del = a.slice(s, a.length - e), add = b.slice(s, b.length - e)
  if (!del.length && !add.length) return []
  const before = a.slice(Math.max(0, s - 3), s), after = a.slice(a.length - e, Math.min(a.length, a.length - e + 3))
  const start = s - before.length
  return [{
    oldStart: start + 1, oldLines: before.length + del.length + after.length,
    newStart: start + 1, newLines: before.length + add.length + after.length,
    lines: [...before.map((l) => ` ${l}`), ...del.map((l) => `-${l}`), ...add.map((l) => `+${l}`), ...after.map((l) => ` ${l}`)],
  }]
}

// ---- tool calls as Claude-shaped blocks ----

export type ToolCall = { id: string; name: string; input: Record<string, unknown> }
export type ToolEnd = { id: string; output: string; isError: boolean; patch?: PatchHunk[] }

const clip = (s: unknown, n: number) => { const t = typeof s === 'string' ? s : s == null ? '' : JSON.stringify(s); return t.length > n ? `${t.slice(0, n)}\n... (${t.length - n} more characters)` : t }
export const OUTPUT_MAX = 20_000

/** "powershell.exe -Command '...'" (how Codex runs commands on Windows) -> just the command */
export const shortCommand = (c: string) =>
  String(c ?? '').replace(/^"?[^"]*powershell(\.exe)?"?\s+(-NoProfile\s+)?-Command\s+/i, '').replace(/^'([\s\S]*)'$/, '$1').trim()

/** one Codex ThreadItem (item/started or item/completed) as a tool call, or null for messages, reasoning and the rest */
export function codexToolCall(item: any): ToolCall | null {
  if (!item?.id) return null
  switch (item.type) {
    case 'commandExecution': return { id: item.id, name: 'Bash', input: { command: shortCommand(item.command), description: '' } }
    case 'fileChange': {
      const paths = (item.changes ?? []).map((c: any) => String(c.path ?? '')).filter(Boolean)
      return { id: item.id, name: paths.length === 1 ? 'Edit' : 'MultiEdit', input: { file_path: paths[0] ?? '', ...(paths.length > 1 ? { files: paths } : {}) } }
    }
    case 'mcpToolCall': return { id: item.id, name: `mcp__${item.server}__${item.tool}`, input: (item.arguments && typeof item.arguments === 'object' ? item.arguments : { arguments: item.arguments }) as Record<string, unknown> }
    case 'dynamicToolCall': return { id: item.id, name: String(item.tool ?? 'tool'), input: (item.arguments ?? {}) as Record<string, unknown> }
    case 'webSearch': return { id: item.id, name: 'WebSearch', input: { query: item.query ?? '' } }
    case 'imageView': return { id: item.id, name: 'Read', input: { file_path: item.path ?? '' } }
    default: return null
  }
}

/** a finished Codex item's result, for the tool call codexToolCall made of it */
export function codexToolEnd(item: any): ToolEnd | null {
  if (!codexToolCall(item)) return null
  switch (item.type) {
    case 'commandExecution': {
      const out = clip(item.aggregatedOutput ?? '', OUTPUT_MAX)
      const failed = item.status === 'failed' || item.status === 'declined' || (typeof item.exitCode === 'number' && item.exitCode !== 0)
      return { id: item.id, output: item.status === 'declined' ? 'The user denied this command.' : `${out}${typeof item.exitCode === 'number' && item.exitCode !== 0 ? `\n(exit code ${item.exitCode})` : ''}`.trim(), isError: failed }
    }
    case 'fileChange': {
      const patch = (item.changes ?? []).flatMap((c: any) => patchFromDiff(c.diff ?? ''))
      const ok = item.status === 'completed'
      return { id: item.id, output: ok ? `Changed ${(item.changes ?? []).map((c: any) => c.path).join(', ')}` : item.status === 'declined' ? 'The user denied this change.' : 'The change failed.', isError: !ok, ...(patch.length ? { patch } : {}) }
    }
    case 'mcpToolCall': {
      const text = item.error ? String(item.error.message ?? item.error) : (item.result?.content ?? []).map((c: any) => c.text ?? '').join('\n')
      return { id: item.id, output: clip(text, OUTPUT_MAX), isError: !!item.error || item.status === 'failed' }
    }
    case 'dynamicToolCall': return { id: item.id, output: clip((item.contentItems ?? []).map((c: any) => c.text ?? '').join('\n'), OUTPUT_MAX), isError: item.success === false }
    default: return { id: item.id, output: '', isError: item.status === 'failed' }
  }
}

/** an ACP tool call (session/update tool_call, or the toolCall of session/request_permission) as a Claude-shaped call */
export function acpToolCall(tc: any): ToolCall {
  const raw = (tc?.rawInput && typeof tc.rawInput === 'object' ? tc.rawInput : {}) as Record<string, any>
  const where = (tc?.locations ?? [])[0]?.path ?? raw.AbsolutePath ?? raw.TargetFile ?? raw.file_path ?? raw.path ?? raw.Path
  const id = String(tc?.toolCallId ?? '')
  const title = String(tc?.title ?? '')
  switch (tc?.kind) {
    case 'execute': return { id, name: 'Bash', input: { command: String(raw.CommandLine ?? raw.command ?? raw.Command ?? title), description: '' } }
    case 'edit': case 'delete': case 'move': return { id, name: 'Edit', input: { file_path: String(where ?? title) } }
    case 'read': return { id, name: 'Read', input: { file_path: String(where ?? title) } }
    case 'search': return { id, name: 'Grep', input: { pattern: String(raw.Query ?? raw.query ?? raw.Pattern ?? title) } }
    case 'fetch': return { id, name: 'WebFetch', input: { url: String(raw.Url ?? raw.url ?? title) } }
    default: {
      // Orbit's own tools reached through the bridge keep their names, so the window shows them as for Claude
      const m = /\bmcp[_:]+orbit[_:/]+(\w+)/i.exec(title) ?? /\borbit[.:/]+(\w+)/i.exec(title)
      const { toolSummary: _drop, ...input } = raw
      return { id, name: m ? `mcp__orbit__${m[1]}` : title || 'tool', input }
    }
  }
}

/** the text and diff an ACP tool call's content carries (on tool_call_update) */
export function acpToolOutput(content: any[] | undefined): { text: string; patch: PatchHunk[] } {
  const text: string[] = []
  const patch: PatchHunk[] = []
  for (const c of content ?? []) {
    if (c?.type === 'content' && c.content?.type === 'text') text.push(String(c.content.text ?? ''))
    else if (c?.type === 'diff' && typeof c.newText === 'string') patch.push(...patchFromTexts(c.oldText, c.newText))
    else if (c?.type === 'terminal') text.push('(terminal output)')
  }
  return { text: clip(text.join('\n'), OUTPUT_MAX), patch }
}

/** `agy models` output ("<id>\t<name>" per line, after a "Fetching ..." line) as model rows */
export function parseAgyModels(text: string): { value: string; displayName: string; description: string }[] {
  return String(text ?? '').split(/\r?\n/).map((l) => l.split('\t')).filter((p) => p.length >= 2 && /^[\w.-]+$/.test(p[0].trim()))
    .map(([id, ...rest]) => ({ value: id.trim(), displayName: rest.join(' ').trim() || id.trim(), description: '' }))
}

// ---- approvals ----

export type AcpOption = { optionId: string; name?: string; kind?: string }
/** the option of a session/request_permission that matches an allow or a deny (allow_once before allow_always) */
export function acpPick(options: AcpOption[], allow: boolean): string | null {
  const want = allow ? ['allow_once', 'allow_always'] : ['reject_once', 'reject_always']
  for (const k of want) { const o = options.find((x) => x.kind === k); if (o) return o.optionId }
  const o = options.find((x) => (allow ? /allow|yes|accept/i : /reject|deny|no\b/i).test(`${x.optionId} ${x.name ?? ''}`))
  return o?.optionId ?? null
}

/** Orbit's permission mode as Codex's approval policy and sandbox */
export function codexPolicy(mode: string): { approvalPolicy: 'untrusted' | 'on-request' | 'never'; sandbox: 'read-only' | 'workspace-write' | 'danger-full-access' } {
  if (mode === 'bypassPermissions') return { approvalPolicy: 'never', sandbox: 'danger-full-access' }
  if (mode === 'plan') return { approvalPolicy: 'untrusted', sandbox: 'read-only' }
  if (mode === 'auto') return { approvalPolicy: 'on-request', sandbox: 'workspace-write' }
  return { approvalPolicy: 'untrusted', sandbox: 'workspace-write' }
}

/** Orbit's permission mode as an agy ACP session mode (bypass stays in agy's default: Orbit answers every ask itself) */
export const acpMode = (mode: string): string => (mode === 'acceptEdits' ? 'accept-edits' : mode === 'plan' ? 'plan' : mode === 'auto' ? 'auto' : 'default')

/** what Orbit answers by itself in a mode, without a card: null = ask the person */
export function autoAnswer(mode: string, name: string): 'allow' | null {
  if (mode === 'bypassPermissions') return 'allow'
  // Orbit's own tools carry their own checks (and ask on a card themselves where it matters: a Quarry write)
  if (name.startsWith('mcp__orbit__')) return 'allow'
  if (mode === 'acceptEdits' && (name === 'Edit' || name === 'MultiEdit' || name === 'Write')) return 'allow'
  if (name === 'Read' || name === 'Grep' || name === 'Glob') return 'allow'
  return null
}

// ---- the transcript ----

export type Line = Record<string, unknown>
export type TranscriptCtx = { sessionId: string; cwd: string; agent: AgentKind; model: string; version: string }
const base = (c: TranscriptCtx, uuid: string, parent: string | null, at: string) =>
  ({ parentUuid: parent, isSidechain: false, userType: 'external', entrypoint: `orbit-${c.agent}`, cwd: c.cwd, sessionId: c.sessionId, version: c.version, uuid, timestamp: at })

export function userLine(c: TranscriptCtx, uuid: string, parent: string | null, at: string, content: unknown): Line {
  return { ...base(c, uuid, parent, at), type: 'user', message: { role: 'user', content } }
}
// no thinking blocks: Claude's API would refuse thinking without its signature when the thread switches back to Claude
export function assistantLine(c: TranscriptCtx, uuid: string, parent: string | null, at: string, content: unknown[], id: string): Line {
  return {
    ...base(c, uuid, parent, at), type: 'assistant',
    message: { id, type: 'message', role: 'assistant', model: c.model || c.agent, content, stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } },
  }
}
export function resultLine(c: TranscriptCtx, uuid: string, parent: string | null, at: string, end: ToolEnd): Line {
  return {
    ...userLine(c, uuid, parent, at, [{ tool_use_id: end.id, type: 'tool_result', content: end.output, is_error: end.isError }]),
    ...(end.patch?.length ? { toolUseResult: { structuredPatch: end.patch } } : {}),
  }
}

/** the uuid of the transcript's last conversation entry (a new one hangs from it), or null for an empty transcript */
export function lastUuid(text: string): string | null {
  const lines = text.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i].trim()
    if (!l.startsWith('{')) continue
    try { const o = JSON.parse(l); if (typeof o.uuid === 'string' && (o.type === 'user' || o.type === 'assistant' || o.type === 'system' || o.type === 'attachment')) return o.uuid } catch { /* a cut-off line */ }
  }
  return null
}

// ---- the handoff when the agent changes ----

type Turn = { who: 'user' | 'agent' | 'tool'; text: string }
const textOf = (c: unknown): string => (typeof c === 'string' ? c : Array.isArray(c) ? c.filter((b: any) => b?.type === 'text').map((b: any) => b.text).join('\n') : '')
const WRAPPER = /^<(command-|local-command|system-reminder|task-notification|bash-|user-prompt|ide_)/

/** a transcript's conversation as plain turns: what the user said, what the agent answered, the tools it used */
export function transcriptTurns(lines: string[]): Turn[] {
  const out: Turn[] = []
  for (const l of lines) {
    if (!l.trim().startsWith('{')) continue
    let o: any
    try { o = JSON.parse(l) } catch { continue }
    if (o.isSidechain || o.isMeta) continue
    const c = o.message?.content
    if (o.type === 'user') {
      if (Array.isArray(c) && c.some((b: any) => b?.type === 'tool_result')) {
        for (const b of c) if (b?.type === 'tool_result') out.push({ who: 'tool', text: `  -> ${b.is_error ? 'failed: ' : ''}${textOf(b.content).replace(/\s+/g, ' ').slice(0, 300)}` })
        continue
      }
      const t = textOf(c).trim()
      if (t && !WRAPPER.test(t) && !o.isCompactSummary) out.push({ who: 'user', text: t })
      else if (t && o.isCompactSummary) out.push({ who: 'agent', text: `(summary of the earlier conversation)\n${t}` })
    } else if (o.type === 'assistant' && Array.isArray(c)) {
      for (const b of c) {
        if (b?.type === 'text' && String(b.text).trim()) out.push({ who: 'agent', text: String(b.text).trim() })
        else if (b?.type === 'tool_use') {
          const i = b.input ?? {}
          const what = i.command ?? i.file_path ?? i.path ?? i.pattern ?? i.query ?? i.url ?? JSON.stringify(i)
          out.push({ who: 'tool', text: `- ${b.name}: ${String(what).replace(/\s+/g, ' ').slice(0, 300)}` })
        }
      }
    }
  }
  return out
}

/**
 * The text a new agent gets in front of its first message when it takes over a thread: the first request, then as
 * many of the latest turns as fit in `maxChars` (about 16k tokens by default), oldest first. Empty when there is
 * nothing before.
 */
export function handoffText(turns: Turn[], from: string, to: string, maxChars = 64_000): string {
  if (!turns.length) return ''
  const fmt = (t: Turn) => (t.who === 'user' ? `User: ${t.text}` : t.who === 'agent' ? `Assistant: ${t.text}` : t.text)
  const firstUser = turns.findIndex((t) => t.who === 'user')
  const head = firstUser >= 0 ? `The first request in this thread:\nUser: ${turns[firstUser].text.slice(0, 4000)}\n` : ''
  const kept: string[] = []
  let used = head.length
  for (let i = turns.length - 1; i > firstUser; i--) {
    const s = fmt(turns[i])
    if (used + s.length + 1 > maxChars) { kept.unshift('(earlier turns left out)'); break }
    kept.unshift(s)
    used += s.length + 1
  }
  return [
    `[Orbit handoff: this thread was worked on by ${from} until now; you (${to}) take over from here. Below is the conversation so far as text. Tool calls are summarised; re-read files before you change them.]`,
    head,
    kept.length ? `The latest turns:\n${kept.join('\n')}` : '',
    '[End of handoff. The user\'s new message follows.]',
  ].filter(Boolean).join('\n')
}

/** who wrote each part of a transcript: the agent of a line (orbit-codex / orbit-gemini entrypoints) or Claude */
export function lineAgent(line: string): AgentKind | null {
  const m = /"entrypoint":"orbit-(codex|gemini)"/.exec(line)
  if (m) return m[1] as AgentKind
  return /"type":"(user|assistant)"/.test(line) ? 'claude' : null
}
