// Claude Code's Artifacts (publish a page to claude.ai, upload assets to it, read and list artifacts) come from its own
// claude-artifacts MCP server, which the CLI leaves out of Agent SDK sessions ("sdk_default_off") unless
// CLAUDE_CODE_ARTIFACT is set. Orbit threads are interactive sessions, so they get it on, as a terminal session does.
// CLAUDE_CODE_ARTIFACT=0 in Orbit's own environment still turns it off, and so do the user's settings
// (enableArtifact: false, a deny rule on Artifact) and the organization's policy: the CLI checks those itself.
export function artifactEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string | undefined> {
  return { ...env, CLAUDE_CODE_ARTIFACT: env.CLAUDE_CODE_ARTIFACT ?? '1' }
}
