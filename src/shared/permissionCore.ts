// A permission request as the thread shows it: chat.ts asks "Allow <tool>? <what>" with the options Allow, Allow for
// this thread and Deny (header "Permission"); the card reads that back into who wants to do what. Pure, for tests.
import type { AskQuestion } from './askCore'

export type PermissionAsk = { tool: string; verb: string; icon: string; what: string; allow: string; deny: string; always?: string }

const VERBS: [RegExp, string, string][] = [
  [/^(Bash|PowerShell)$/, 'run a command', 'terminal'],
  [/^(Edit|MultiEdit|Write|NotebookEdit)$/, 'change a file', 'edit'],
  [/^(WebFetch|WebSearch)$/, 'reach the web', 'globe'],
  [/^Read$/, 'read a file', 'file'],
]

/** the request inside a question card, or null when the card is a real question */
export function permissionAsk(qs: AskQuestion[]): PermissionAsk | null {
  if (qs.length !== 1 || qs[0].header !== 'Permission') return null
  const labels = qs[0].options.map((o) => o.label)
  if (!labels.includes('Allow') || !labels.includes('Deny')) return null
  const m = /^Allow (\S+)\? ?([\s\S]*)$/.exec(qs[0].question)
  if (!m) return null
  const tool = m[1]
  const hit = VERBS.find(([re]) => re.test(tool))
  const mcp = /^mcp__([^_]+(?:_[^_]+)*)__(.+)$/.exec(tool)
  const verb = hit ? hit[1] : mcp ? `use ${mcp[2].replace(/_/g, ' ')} (${mcp[1]})` : `use ${tool}`
  return {
    tool, verb, icon: hit ? hit[2] : 'tools', what: m[2].trim() || tool,
    allow: 'Allow', deny: 'Deny', ...(labels.includes('Allow for this thread') ? { always: 'Allow for this thread' } : {}),
  }
}
