import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

describe('proxy-invalid-matcher', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
  })

  const message = `/proxy contains invalid middleware config: Invalid source '/other/:path(': Unbalanced pattern at 12 at "matcher[0]"`
  let validProxy: string
  beforeAll(async () => {
    validProxy = await next.readFile('proxy.ts')
  })
  const invalidProxy = () => validProxy.replace("'/other'", "'/other/:path('")

  it('reports a matcher source that does not parse at startup as the user wrote it', async () => {
    await next.patchFile('proxy.ts', invalidProxy())
    await next.start().catch(() => {})

    // The check runs once the first native update is installed.
    await retry(async () => {
      expect(next.cliOutput).toContain(message)
    }, 15_000)
    expect(next.cliOutput).not.toContain('Invalid source:')
    await next.stop()
  })

  it('reports a matcher source that does not parse after an edit as the user wrote it', async () => {
    await next.patchFile('proxy.ts', validProxy)
    await next.start()
    const res = await next.fetch('/other')
    expect(res.headers.get('x-from-proxy')).toBe('true')

    const outputIndex = next.cliOutput.length
    await next.patchFile('proxy.ts', invalidProxy())

    // Watchpack polls every 5007ms when WATCHPACK_POLLING=true.
    await retry(async () => {
      expect(next.cliOutput.slice(outputIndex)).toContain(message)
    }, 15_000)
    expect(next.cliOutput.slice(outputIndex)).not.toContain('Invalid source:')
  })
})
