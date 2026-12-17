import { nextTestSetup } from 'e2e-utils'

describe('agent build reminder without experimental.agentVerification', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
  })

  it('says nothing to an agent that runs the build', async () => {
    const { cliOutput } = await next.build({ env: { AI_AGENT: 'test' } })
    expect(cliOutput).not.toContain('A build is not needed to test each change')
  })
})
