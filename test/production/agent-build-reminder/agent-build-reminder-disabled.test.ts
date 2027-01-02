import { nextTestSetup } from 'e2e-utils'

describe('agent build reminder with agentRules disabled', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
    nextConfig: { agentRules: false },
  })

  it('says nothing to an agent that runs the build', async () => {
    // Not CI, where the line is never printed: only the option decides.
    const { cliOutput } = await next.build({
      env: { AI_AGENT: 'test', CI: '', GITHUB_ACTIONS: '' },
    })
    expect(cliOutput).not.toContain(
      "Still editing? Don't rebuild the whole app."
    )
  })
})
