import { test } from 'vitest'
import assert from 'node:assert/strict'
import { permissionAsk } from '../../src/shared/permissionCore'

const opts = [{ label: 'Allow', description: '' }, { label: 'Allow for this thread', description: '' }, { label: 'Deny', description: '' }]
test('a permission question reads back as who wants to do what', () => {
  const p = permissionAsk([{ question: 'Allow Bash? npm test', header: 'Permission', multiSelect: false, options: opts }])
  assert.deepEqual(p, { tool: 'Bash', verb: 'run a command', icon: 'terminal', what: 'npm test', allow: 'Allow', deny: 'Deny', always: 'Allow for this thread' })
  assert.equal(permissionAsk([{ question: 'Allow Edit? C:/a.ts', header: 'Permission', multiSelect: false, options: opts }])?.verb, 'change a file')
  assert.equal(permissionAsk([{ question: 'Allow mcp__github__create_issue? {}', header: 'Permission', multiSelect: false, options: opts }])?.verb, 'use create issue (github)')
})
test('a real question stays a question', () => {
  assert.equal(permissionAsk([{ question: 'Which one?', header: 'Pick', multiSelect: false, options: opts }]), null)
  assert.equal(permissionAsk([{ question: 'Allow Bash? x', header: 'Permission', multiSelect: false, options: [{ label: 'Yes', description: '' }] }]), null)
})
