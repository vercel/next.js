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

// A direct export of a reserved route segment config must keep working. The
// fixture uses `maxDuration` rather than `dynamic` so this control can stay
// active in every variant: `dynamic` is incompatible with Cache Components,
// and gating the control would not spare the deploy variant, where the flag
// comes from the platform config rather than the fixture.
describe('reject-destructured-route-segment-configs allowed', () => {
  const { next } = nextTestSetup({
    files: __dirname + '/fixtures/allowed',
  })

  it('should build and serve a direct route segment config export', async () => {
    const $ = await next.render$('/')
    expect($('p').text()).toBe('Hello')
  })
})
