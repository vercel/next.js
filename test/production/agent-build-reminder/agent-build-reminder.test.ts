import { nextTestSetup } from 'e2e-utils'
import { NO_AGENT_ENV } from '../../development/app-dir/agent-rules-auto-generate/agent-rules.util'

describe('agent build reminder', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
    nextConfig: { experimental: { agentVerification: true } },
  })

  it('tells an agent that a build is not needed to test each change', async () => {
    // The test run itself is CI: this build is given an environment that is
    // not.
    const { cliOutput } = await next.build({
      env: { AI_AGENT: 'test', CI: '', GITHUB_ACTIONS: '' },
    })
    expect(cliOutput).toContain(
      'A build is not needed to test each change: next check route <path>'
    )
    expect(cliOutput).toContain('interaction tests give the same result there')
  })

  it('says nothing to an agent in CI', async () => {
    const { cliOutput } = await next.build({
      env: { AI_AGENT: 'test', CI: '1' },
    })
    expect(cliOutput).not.toContain('A build is not needed to test each change')
  })

  it('says nothing when no agent runs the build', async () => {
    // Not CI, where the line is never printed: only the agent decides.
    const { cliOutput } = await next.build({
      env: { ...NO_AGENT_ENV, CI: '', GITHUB_ACTIONS: '' },
    })
    expect(cliOutput).not.toContain('A build is not needed to test each change')
  })
})
