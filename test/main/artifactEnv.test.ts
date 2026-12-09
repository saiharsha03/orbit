import { describe, expect, it } from 'vitest'
import { artifactEnv } from '../../src/main/artifactEnv'

describe('artifactEnv', () => {
  it('turns Claude Code Artifacts on for a session and keeps the rest of the environment', () => {
    expect(artifactEnv({ PATH: '/bin' })).toEqual({ PATH: '/bin', CLAUDE_CODE_ARTIFACT: '1' })
  })
  it('keeps an explicit off from Orbit’s own environment', () => {
    expect(artifactEnv({ CLAUDE_CODE_ARTIFACT: '0' }).CLAUDE_CODE_ARTIFACT).toBe('0')
  })
})
