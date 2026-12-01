// Codex and Gemini threads against the real CLIs on this machine, when HIVE_AGENT_REAL=1 (skipped otherwise: they
// use the user's own Codex and Antigravity logins). Each runs two turns in an empty folder: a command that must ask
// first (allowed, then the second turn's one denied), and a call to an Orbit tool through the stdio bridge.
import { afterAll, describe, test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { createSdkMcpServer, tool, type SDKMessage, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import { agentQuery } from '../../src/main/agentQuery'
import { bridgeFor } from '../../src/main/orbitBridge'

const on = process.env.HIVE_AGENT_REAL === '1'
const only = (process.env.HIVE_AGENT_ONLY ?? 'codex,gemini').split(',')
const dirs: string[] = []
afterAll(async () => {
  await new Promise((r) => setTimeout(r, 2000)) // the agent's process tree lets go of its folder
  for (const d of dirs) try { rmSync(d, { recursive: true, force: true }) } catch { /* left in the temp folder */ }
})

const user = (text: string): SDKUserMessage => ({ type: 'user', uuid: randomUUID(), message: { role: 'user', content: text }, parent_tool_use_id: null } as unknown as SDKUserMessage)

for (const agent of ['codex', 'gemini'] as const) {
  describe.skipIf(!on || !only.includes(agent))(`a real ${agent} thread`, () => {
    test('asks before a command, answers, calls an Orbit tool, keeps a transcript', { timeout: 600_000 }, async () => {
      const cwd = mkdtempSync(join(tmpdir(), `orbit-${agent}-`))
      dirs.push(cwd)
      let pinged = ''
      const orbit = createSdkMcpServer({ name: 'orbit', version: '1.0.0', tools: [
        tool('ping', 'Answers pong with the word it was given. Call it when the user asks to ping Orbit.', { word: z.string() }, async ({ word }) => { pinged = word; return { content: [{ type: 'text' as const, text: `pong ${word}` }] } }),
      ] })
      const asks: string[] = []
      let allow = true
      const waiting: SDKUserMessage[] = []
      let wake: (() => void) | null = null
      async function* prompt() { for (;;) { while (waiting.length) yield waiting.shift()!; await new Promise<void>((r) => (wake = r)) } }
      const push = (m: SDKUserMessage) => { waiting.push(m); wake?.() }
      const transcript = join(cwd, 'transcript.jsonl')
      const q = agentQuery(prompt(), {
        agent, tabId: 't1', cwd, mode: 'default', mcp: bridgeFor(orbit.instance as any), intro: 'You are a test thread.', dirs: [],
        canUseTool: async (name, input) => { asks.push(`${name}: ${JSON.stringify(input)}`); return allow ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: 'no' } },
        transcriptPath: () => transcript,
      })
      const seen: SDKMessage[] = []
      const results: any[] = []
      const reader = (async () => { for await (const m of q) { seen.push(m); if (m.type === 'result') results.push(m) } })()
      const turn = async (text: string) => { const n = results.length; push(user(text)); while (results.length === n) await new Promise((r) => setTimeout(r, 250)) }

      await turn('Run this shell command exactly: echo orbit-ok-123 . Then reply with only what it printed.')
      assert.equal(results[0].is_error, false, JSON.stringify(results[0]))
      assert.ok(asks.length >= 1, `asked first: ${asks.join(' | ')}`)
      assert.ok(seen.some((m) => m.type === 'system' && (m as any).subtype === 'init'), 'init')
      assert.ok(seen.some((m) => m.type === 'user' && (m as any).isReplay), 'the message was echoed as read')
      assert.ok(seen.some((m) => m.type === 'assistant' && ((m as any).message.content as any[]).some((b) => b.type === 'tool_use' && b.name === 'Bash')), 'a Bash call')
      assert.match(String(results[0].result), /orbit-ok-123/)

      allow = false
      const before = asks.length
      await turn('Call the ping tool of the "orbit" MCP server with the word kiwi, then try to run: echo second-cmd . Reply with what the tool answered.')
      if (process.env.HIVE_AGENT_DEBUG) console.log(JSON.stringify(seen.filter((m) => m.type === 'assistant' || m.type === 'result' || (m.type === 'user' && !(m as any).isReplay)).map((m: any) => m.message?.content ?? m.result), null, 1).slice(0, 6000), asks)
      assert.equal(pinged, 'kiwi', 'the Orbit tool was called through the bridge')
      assert.ok(seen.some((m) => m.type === 'user' && JSON.stringify((m as any).message.content).includes('pong kiwi')), 'the tool answered pong kiwi')
      assert.ok(asks.length > before, 'the second command asked too (and was denied)')

      const lines = readFileSync(transcript, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
      assert.ok(lines.filter((l) => l.type === 'user' && typeof l.message.content === 'string').length === 2, 'both messages in the transcript')
      assert.ok(lines.every((l) => l.entrypoint === `orbit-${agent}`))
      for (let i = 1; i < lines.length; i++) assert.equal(lines[i].parentUuid, lines[i - 1].uuid, 'one chain')
      q.close()
      await reader.catch(() => {})
    })
  })
}

// The switch back: a Gemini thread's transcript (written by Orbit into Claude Code's projects folder) resumed by
// Claude, which must see what Gemini did. Uses Haiku on the user's Claude login, one short turn.
describe.skipIf(!on || !only.includes('gemini'))('a Gemini thread switched to Claude', () => {
  test('Claude resumes the transcript Orbit wrote and knows what Gemini ran', { timeout: 600_000 }, async () => {
    const { query } = await import('@anthropic-ai/claude-agent-sdk')
    const { claudeExecutable } = await import('../../src/main/engine')
    const { homedir } = await import('node:os')
    const cwd = mkdtempSync(join(tmpdir(), 'orbit-switch-'))
    dirs.push(cwd)
    const path = (c: string, id: string) => join(homedir(), '.claude', 'projects', c.replace(/[^A-Za-z0-9]/g, '-'), `${id}.jsonl`)
    const orbit = createSdkMcpServer({ name: 'orbit', version: '1.0.0', tools: [] })
    const waiting: SDKUserMessage[] = []
    let wake: (() => void) | null = null
    async function* prompt() { for (;;) { while (waiting.length) yield waiting.shift()!; await new Promise<void>((r) => (wake = r)) } }
    const q = agentQuery(prompt(), {
      agent: 'gemini', tabId: 't2', cwd, mode: 'bypassPermissions', mcp: bridgeFor(orbit.instance as any), intro: '', dirs: [],
      canUseTool: async (_n, input) => ({ behavior: 'allow', updatedInput: input }), transcriptPath: path,
    })
    let sessionId = ''
    let done = false
    const reader = (async () => { for await (const m of q) { if ((m as any).subtype === 'init') sessionId = (m as any).session_id; if (m.type === 'result') done = true } })()
    waiting.push(user('Run this shell command: echo zebra-4471 . Then reply with only what it printed.')); (wake as (() => void) | null)?.()
    while (!done) await new Promise((r) => setTimeout(r, 250))
    q.close()
    await reader.catch(() => {})
    const claude = query({
      prompt: 'Earlier in this conversation a shell command printed a word with a number. What exactly did it print? Reply with only that.',
      options: { cwd, resume: sessionId, model: 'haiku', maxTurns: 1, settingSources: [], pathToClaudeCodeExecutable: claudeExecutable(), permissionMode: 'default', canUseTool: async () => ({ behavior: 'deny', message: 'no tools' }) },
    })
    let answer = ''
    let err = ''
    for await (const m of claude) if (m.type === 'result') { answer = (m as any).result ?? ''; err = (m as any).is_error ? JSON.stringify(m).slice(0, 800) : '' }
    rmSync(path(cwd, sessionId), { force: true })
    assert.equal(err, '')
    assert.match(answer, /zebra-4471/)
  })
})
