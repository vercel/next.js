import { nextTestSetup } from 'e2e-utils'
import fs from 'fs'
import path from 'path'
import {
  AGENT_RULES_MARKER,
  AGENT_VERIFICATION_MARKER,
  NO_AGENT_ENV,
} from './agent-rules.util'

describe('agent-verification auto-generate on next dev (enabled)', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    env: NO_AGENT_ENV,
    nextConfig: {
      experimental: {
        agentVerification: true,
      },
    },
  })

  it('creates a separate managed verification block', async () => {
    await next.fetch('/')
    const content = fs.readFileSync(
      path.join(next.testDir, 'AGENTS.md'),
      'utf-8'
    )
    expect(content).toContain(AGENT_RULES_MARKER)
    expect(content).toContain(AGENT_VERIFICATION_MARKER)
    expect(content).toContain(
      'To verify a change, run `next check route` with the paths it affects, such as `next check route /dashboard /settings`.'
    )
    // When to build, and nothing about `next start`: naming a command makes
    // it more likely to be run.
    expect(content).toContain(
      'It checks them on the dev server, so run `next build` once before you finish, not after each change.'
    )
    expect(content).not.toContain('next start')
    expect(next.cliOutput).toContain(
      'Set `experimental.agentVerification: false` in next.config to disable.'
    )
  })
})

describe('agent-verification auto-generate on next dev (default)', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    env: NO_AGENT_ENV,
  })

  it('writes no verification block', async () => {
    await next.fetch('/')
    const content = fs.readFileSync(
      path.join(next.testDir, 'AGENTS.md'),
      'utf-8'
    )
    expect(content).toContain(AGENT_RULES_MARKER)
    expect(content).not.toContain(AGENT_VERIFICATION_MARKER)
    expect(content).not.toContain('next check')
  })
})
