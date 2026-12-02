import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

const conflictMessage =
  'Both middleware file "./middleware.ts" and proxy file "./proxy.ts" are detected. Please use "./proxy.ts" only.'

describe('dev-startup-scan-error', () => {
  // The fixture starts with both middleware.ts and proxy.ts. The route scan
  // throws for this conflict before it reaches its own error handling.
  const { next } = nextTestSetup({
    files: __dirname,
  })

  // Fails fast instead of waiting for the test timeout when the dev server
  // never finishes starting.
  const fetchWithTimeout = (pathname: string) =>
    next.fetch(pathname, { signal: AbortSignal.timeout(20_000) })

  it('settles startup and reports the conflict without an unhandled rejection', async () => {
    const res = await fetchWithTimeout('/')
    expect(res.status).toBeGreaterThan(0)

    await retry(() => {
      expect(next.cliOutput).toContain(conflictMessage)
    })
    expect(next.cliOutput).not.toContain('Unhandled Rejection')
  })

  it('recovers once the conflict is fixed, and again after it reappears', async () => {
    const middleware = await next.readFile('middleware.ts')

    await next.deleteFile('middleware.ts')
    await retry(async () => {
      const res = await fetchWithTimeout('/')
      expect(res.status).toBe(200)
      expect(await res.text()).toContain('hello world')
    })

    // The conflict comes back after startup: it's reported again, and the
    // server keeps responding.
    const outputIndex = next.cliOutput.length
    await next.patchFile('middleware.ts', middleware)
    await retry(() => {
      expect(next.cliOutput.slice(outputIndex)).toContain(conflictMessage)
    })
    const res = await fetchWithTimeout('/')
    expect(res.status).toBeGreaterThan(0)

    // An unrelated change while the conflict stands rescans without
    // reporting the same conflict again.
    await next.patchFile('app/page.tsx', (content = '') =>
      content.replace('hello world', 'hello again')
    )

    await next.deleteFile('middleware.ts')
    await retry(async () => {
      const res = await fetchWithTimeout('/')
      expect(res.status).toBe(200)
      expect(await res.text()).toContain('hello again')
    })
    expect(
      next.cliOutput.slice(outputIndex).split(conflictMessage).length - 1
    ).toBe(1)
    expect(next.cliOutput).not.toContain('Unhandled Rejection')
  })
})
