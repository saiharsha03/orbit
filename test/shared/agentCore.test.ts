import { describe, test } from 'vitest'
import assert from 'node:assert/strict'
import {
  acpMode, acpPick, acpToolCall, acpToolOutput, autoAnswer, codexPolicy, codexToolCall, codexToolEnd, handoffText, isAgent, lastUuid,
  lineAgent, parseAgyModels, patchFromDiff, patchFromTexts, shortCommand, transcriptTurns,
} from '../../src/shared/agentCore'

describe('diffs', () => {
  test('a unified diff becomes structuredPatch hunks', () => {
    const p = patchFromDiff('--- a/x.ts\n+++ b/x.ts\n@@ -1,2 +1,3 @@\n a\n-b\n+c\n+d\n\\ No newline at end of file')
    assert.deepEqual(p, [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 3, lines: [' a', '-b', '+c', '+d'] }])
    assert.deepEqual(patchFromDiff('no hunks here'), [])
  })
  test('old and new text: a new file is all added; an edit keeps three lines around it', () => {
    assert.deepEqual(patchFromTexts(null, 'x\ny'), [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 2, lines: ['+x', '+y'] }])
    const [h] = patchFromTexts('1\n2\n3\n4\n5\n6', '1\n2\n3\nfour\n5\n6')
    assert.deepEqual(h.lines, [' 1', ' 2', ' 3', '-4', '+four', ' 5', ' 6'])
    assert.deepEqual(patchFromTexts('same', 'same'), [])
  })
})

describe('Codex items', () => {
  test('a command, a file change and an Orbit tool call as Claude-shaped calls', () => {
    assert.deepEqual(codexToolCall({ id: 'c1', type: 'commandExecution', command: '"C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -Command \'echo hi\'' }),
      { id: 'c1', name: 'Bash', input: { command: 'echo hi', description: '' } })
    assert.equal(codexToolCall({ id: 'f', type: 'fileChange', changes: [{ path: 'a.ts' }] })?.name, 'Edit')
    assert.equal(codexToolCall({ id: 'm', type: 'mcpToolCall', server: 'orbit', tool: 'add_todo', arguments: { text: 'x' } })?.name, 'mcp__orbit__add_todo')
    assert.equal(codexToolCall({ id: 'r', type: 'reasoning' }), null)
  })
  test('their results: exit codes, declined, patches', () => {
    assert.deepEqual(codexToolEnd({ id: 'c', type: 'commandExecution', status: 'completed', aggregatedOutput: 'ok', exitCode: 0 }), { id: 'c', output: 'ok', isError: false })
    assert.equal(codexToolEnd({ id: 'c', type: 'commandExecution', status: 'failed', aggregatedOutput: 'x', exitCode: 2 })?.isError, true)
    assert.match(codexToolEnd({ id: 'c', type: 'commandExecution', status: 'declined' })!.output, /denied/)
    const f = codexToolEnd({ id: 'f', type: 'fileChange', status: 'completed', changes: [{ path: 'a', diff: '@@ -1 +1 @@\n-a\n+b' }] })!
    assert.equal(f.patch?.[0].lines.join(','), '-a,+b')
  })
  test('shortCommand leaves a plain command alone', () => { assert.equal(shortCommand('git status'), 'git status') })
})

describe('ACP tool calls', () => {
  test('kinds map to Bash, Edit, Read; Orbit tools keep their names', () => {
    assert.equal(acpToolCall({ toolCallId: '1', kind: 'execute', rawInput: { CommandLine: 'dir' } }).input.command, 'dir')
    assert.equal(acpToolCall({ toolCallId: '2', kind: 'edit', locations: [{ path: 'C:/a.ts' }] }).input.file_path, 'C:/a.ts')
    const o = acpToolCall({ toolCallId: '3', title: 'Run mcp_orbit_ping', rawInput: { toolSummary: 'x', word: 'kiwi' } })
    assert.deepEqual([o.name, o.input], ['mcp__orbit__ping', { word: 'kiwi' }])
  })
  test('output text and diffs', () => {
    const o = acpToolOutput([{ type: 'content', content: { type: 'text', text: 'done' } }, { type: 'diff', path: 'a', oldText: 'a', newText: 'b' }])
    assert.equal(o.text, 'done')
    assert.equal(o.patch.length, 1)
  })
  test('the permission option for allow and deny', () => {
    const opts = [{ optionId: 'a1', kind: 'allow_always' }, { optionId: 'a0', kind: 'allow_once' }, { optionId: 'r0', kind: 'reject_once' }]
    assert.equal(acpPick(opts, true), 'a0')
    assert.equal(acpPick(opts, false), 'r0')
    assert.equal(acpPick([{ optionId: 'proceed_once', name: 'Allow' }], true), 'proceed_once')
  })
})

describe('modes and answers', () => {
  test('Orbit modes as Codex policies and agy modes', () => {
    assert.deepEqual(codexPolicy('default'), { approvalPolicy: 'untrusted', sandbox: 'workspace-write' })
    assert.deepEqual(codexPolicy('bypassPermissions'), { approvalPolicy: 'never', sandbox: 'danger-full-access' })
    assert.equal(codexPolicy('plan').sandbox, 'read-only')
    assert.deepEqual(['default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions'].map(acpMode), ['default', 'accept-edits', 'plan', 'auto', 'default'])
  })
  test('what is allowed without a card', () => {
    assert.equal(autoAnswer('default', 'Bash'), null)
    assert.equal(autoAnswer('default', 'mcp__orbit__add_todo'), 'allow')
    assert.equal(autoAnswer('acceptEdits', 'Edit'), 'allow')
    assert.equal(autoAnswer('acceptEdits', 'Bash'), null)
    assert.equal(autoAnswer('bypassPermissions', 'Bash'), 'allow')
  })
})

describe('transcript and handoff', () => {
  const lines = [
    JSON.stringify({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'Fix the login bug' } }),
    JSON.stringify({ type: 'assistant', uuid: 'a1', entrypoint: 'orbit-gemini', message: { content: [{ type: 'tool_use', id: 't', name: 'Bash', input: { command: 'npm test' } }] } }),
    JSON.stringify({ type: 'user', uuid: 'r1', entrypoint: 'orbit-gemini', message: { content: [{ type: 'tool_result', tool_use_id: 't', content: '3 failing', is_error: true }] } }),
    JSON.stringify({ type: 'assistant', uuid: 'a2', entrypoint: 'orbit-gemini', message: { content: [{ type: 'text', text: 'Three tests fail in auth.' }] } }),
  ]
  test('the last entry is where a new line hangs', () => {
    assert.equal(lastUuid(lines.join('\n') + '\n{"type":"custom-title"}\n'), 'a2')
    assert.equal(lastUuid(''), null)
  })
  test('who wrote a line', () => {
    assert.deepEqual(lines.map(lineAgent), ['claude', 'gemini', 'gemini', 'gemini'])
    assert.equal(lineAgent('{"type":"custom-title"}'), null)
  })
  test('the handoff has the first request, the commands and the latest answer, and fits its budget', () => {
    const h = handoffText(transcriptTurns(lines), 'Gemini', 'Claude')
    assert.match(h, /Fix the login bug/)
    assert.match(h, /- Bash: npm test/)
    assert.match(h, /failed: 3 failing/)
    assert.match(h, /Three tests fail in auth/)
    const many = Array.from({ length: 400 }, (_, i) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: `answer ${i} `.repeat(30) }] } }))
    const small = handoffText(transcriptTurns([lines[0], ...many]), 'Codex', 'Gemini', 5000)
    assert.ok(small.length < 6000)
    assert.match(small, /earlier turns left out/)
    assert.match(small, /answer 399/)
    assert.equal(handoffText([], 'a', 'b'), '')
  })
})

test('agents and agy models', () => {
  assert.equal(isAgent('codex'), true)
  assert.equal(isAgent('gpt'), false)
  assert.deepEqual(parseAgyModels('Fetching available models...\ngemini-4-neon-high\tGemini 4 Neon (High)\n'), [{ value: 'gemini-4-neon-high', displayName: 'Gemini 4 Neon (High)', description: '' }])
})

test('Gemini and Codex model names read as names', async () => {
  const { modelLabel } = await import('../../src/shared/statusCore')
  assert.equal(modelLabel('gemini-4-neon-high'), 'Gemini 4 Neon (High)')
  assert.equal(modelLabel('gemini-3.8-flash-xhigh'), 'Gemini 3.8 Flash (XHigh)')
  assert.equal(modelLabel('gpt-6.1-sol'), 'GPT-6.1 Sol')
  assert.equal(modelLabel('claude-opus-5-5'), 'Opus 5.5')
  assert.equal(modelLabel('o9-mini'), 'o9-mini')
})
