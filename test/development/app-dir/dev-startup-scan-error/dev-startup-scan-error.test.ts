import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

const conflictMessage =
  'Both middleware file "./middleware.ts" and proxy file "./proxy.ts" are detected. Please use "./proxy.ts" only.'
const secret = 'protected-secret-content'

describe('dev-startup-scan-error', () => {
  // The fixture starts with both middleware.ts and proxy.ts. The route scan
  // throws for this conflict before it publishes the Proxy matcher. The Proxy
  // protects public/secret.txt.
  const { next } = nextTestSetup({
    files: __dirname,
  })

  // Fails fast instead of waiting for the test timeout when the dev server
  // never finishes starting.
  const fetchWithTimeout = (
    pathname: string,
    init: { method?: string; headers?: Record<string, string> } = {}
  ) => next.fetch(pathname, { ...init, signal: AbortSignal.timeout(20_000) })

  async function expectBlocked(pathname: string) {
    const res = await fetchWithTimeout(pathname)
    expect(res.status).toBe(500)
    const body = await res.text()
    expect(body).toContain(conflictMessage)
    expect(body).not.toContain(secret)
  }

  async function expectProtected() {
    const unauthorized = await fetchWithTimeout('/secret.txt')
    expect(unauthorized.status).toBe(401)
    expect(await unauthorized.text()).not.toContain(secret)

    const authorized = await fetchWithTimeout('/secret.txt', {
      headers: { authorization: 'Bearer test' },
    })
    expect(authorized.status).toBe(200)
    expect(await authorized.text()).toContain(secret)
  }

  it('settles startup but rejects requests while the routing state is invalid', async () => {
    await expectBlocked('/secret.txt')
    await expectBlocked('/secret.txt?x=1')
    await expectBlocked('/')

    const head = await fetchWithTimeout('/secret.txt', { method: 'HEAD' })
    expect(head.status).toBe(500)

    expect(next.cliOutput).toContain(conflictMessage)
    expect(next.cliOutput).not.toContain('Unhandled Rejection')
  })

  it('recovers once the conflict is fixed, and fails closed again when it reappears', async () => {
    const middleware = await next.readFile('middleware.ts')

    await next.deleteFile('middleware.ts')
    await retry(expectProtected)
    // The startup scan failed, so the first successful scan is the initial
    // one and writes the typed env definitions.
    await retry(async () => {
      expect(await next.readFile(`${next.distDir}/types/env.d.ts`)).toContain(
        'interface ProcessEnv'
      )
    })
    const page = await fetchWithTimeout('/')
    expect(page.status).toBe(200)
    expect(await page.text()).toContain('hello world')

    // Added before the conflict comes back, so that the failing scans below
    // visit it before they throw.
    await next.patchFile('.env', 'SCAN_ERROR_ENV=initial\n')
    await retry(async () => {
      const res = await fetchWithTimeout('/')
      expect(await res.text()).toMatch(/env: (<!-- -->)?initial/)
    })

    // The conflict comes back after startup: it's reported again, and
    // requests are rejected instead of bypassing the Proxy.
    const outputIndex = next.cliOutput.length
    await next.patchFile('middleware.ts', middleware)
    await retry(() => expectBlocked('/secret.txt'))
    expect(next.cliOutput.slice(outputIndex)).toContain(conflictMessage)

    // An unrelated change while the conflict stands rescans without
    // reporting the same conflict again.
    await next.patchFile('app/page.tsx', (content = '') =>
      content.replace('hello world', 'hello again')
    )
    await expectBlocked('/secret.txt')

    // A failed scan doesn't record the files it saw, so an env file changed
    // while the conflict stands is still reloaded once the scan recovers.
    await next.patchFile('.env', 'SCAN_ERROR_ENV=updated\n')
    await expectBlocked('/secret.txt')

    await next.deleteFile('middleware.ts')
    await retry(expectProtected)
    await retry(async () => {
      const res = await fetchWithTimeout('/')
      expect(res.status).toBe(200)
      const html = await res.text()
      expect(html).toContain('hello again')
      expect(html).toMatch(/env: (<!-- -->)?updated/)
    })
    expect(
      next.cliOutput.slice(outputIndex).split(conflictMessage).length - 1
    ).toBe(1)
    expect(next.cliOutput).not.toContain('Unhandled Rejection')
  })
})
