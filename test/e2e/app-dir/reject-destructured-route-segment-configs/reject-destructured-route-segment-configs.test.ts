import { nextTestSetup } from 'e2e-utils'
import { retry, waitForRedbox, getRedboxSource } from 'next-test-utils'

const message = `Route segment config "dynamic" cannot be destructured. Use \`export const dynamic = ...\` instead.`

describe('reject-destructured-route-segment-configs', () => {
  const { next, isNextDev } = nextTestSetup({
    files: __dirname + '/fixtures/destructured',
    skipStart: true,
  })

  it('should error when a route segment config is destructured', async () => {
    if (isNextDev) {
      await next.start()

      const browser = await next.browser('/')
      await waitForRedbox(browser)
      // The description differs between bundlers, but both point at the
      // offending binding in the source.
      await retry(async () => {
        expect(await getRedboxSource(browser)).toContain(message)
      })
      return
    }

    // The build is expected to fail.
    await expect(next.start()).rejects.toThrow()
    expect(next.cliOutput).toContain(message)
  }, 240_000)
})

describe('reject-destructured-route-segment-configs from a call expression', () => {
  const { next, isNextDev } = nextTestSetup({
    files: __dirname + '/fixtures/destructured-call',
    skipStart: true,
  })

  it('should error when a route segment config is destructured from a call', async () => {
    if (isNextDev) {
      await next.start()

      const browser = await next.browser('/')
      await waitForRedbox(browser)
      await retry(async () => {
        expect(await getRedboxSource(browser)).toContain(message)
      })
      return
    }

    await expect(next.start()).rejects.toThrow()
    expect(next.cliOutput).toContain(message)
  }, 240_000)
})

// A direct `dynamic` export is intentionally incompatible with Cache Components
// (`Route segment config "dynamic" is not compatible with
// nextConfig.cacheComponents`), so this control only holds with the flag off in
// the fixture. The destructured assertions above cover both variants.
// @force-gate !cacheComponents
describe('reject-destructured-route-segment-configs allowed', () => {
  const { next } = nextTestSetup({
    files: __dirname + '/fixtures/allowed',
  })

  it('should build and serve a direct route segment config export', async () => {
    const $ = await next.render$('/')
    expect($('p').text()).toBe('Hello')
  })
})
