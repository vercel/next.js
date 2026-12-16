import { nextTestSetup } from 'e2e-utils'

describe('agent build reminder', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
  })

  it('tells an agent that a build is not needed to test each change', async () => {
    const { cliOutput } = await next.build({ env: { AI_AGENT: 'test' } })
    expect(cliOutput).toContain(
      'A build is not needed to test each change: next check <route>'
    )
  })

  it('says nothing when no agent runs the build', async () => {
    const { cliOutput } = await next.build({
      env: {
        AI_AGENT: '',
        CLAUDECODE: '',
        CLAUDE_CODE: '',
        CODEX_SANDBOX: '',
        CODEX_CI: '',
        CODEX_THREAD_ID: '',
        CURSOR_AGENT: '',
      },
    })
    expect(cliOutput).not.toContain('A build is not needed to test each change')
  })
})
