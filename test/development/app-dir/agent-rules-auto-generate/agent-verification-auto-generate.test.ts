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
      'After a change, run `next check` with the paths it affects, such as `next check /dashboard /settings`.'
    )
    // When to build, and nothing about `next start`: naming a command makes
    // it more likely to be run.
    expect(content).toContain(
      'Do not run `next build` while you are still editing, whether to see if a change works or to run your own browser tests. Run those on the dev server. Prefetching needs no build either: `next check` shows the instant UI, what a person sees at a click on a link with what it prefetched. Make sure that it is what you mean to show. Build once, after your last edit.'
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
