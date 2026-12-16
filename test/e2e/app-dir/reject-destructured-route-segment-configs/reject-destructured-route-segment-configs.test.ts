import { nextTestSetup } from 'e2e-utils'
import { gate, retry, waitForRedbox, getRedboxSource } from 'next-test-utils'

const message = `Route segment config "dynamic" cannot be destructured. Use \`export const dynamic = ...\` instead.`

describe('reject-destructured-route-segment-configs', () => {
  const { next, isNextDev } = nextTestSetup({
    files: __dirname + '/fixtures/destructured',
    skipStart: true,
  })

  it('should error when a route segment config is destructured', async () => {
    if (isNextDev) {
      await next.start()

      if (await gate('turbopack')) {
        // Turbopack reports the parse issue together with the compilation of the
        // page, so the message reaches the browser.
        const browser = await next.browser('/')
        await waitForRedbox(browser)
        await retry(async () => {
          expect(await getRedboxSource(browser)).toContain(message)
        })
        return
      }

      // The webpack dev server logs the diagnostic while building the entry.
      await next.render('/')
      await retry(async () => {
        expect(next.cliOutput).toContain(message)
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

      if (await gate('turbopack')) {
        const browser = await next.browser('/')
        await waitForRedbox(browser)
        await retry(async () => {
          expect(await getRedboxSource(browser)).toContain(message)
        })
        return
      }

      await next.render('/')
      await retry(async () => {
        expect(next.cliOutput).toContain(message)
      })
      return
    }

    await expect(next.start()).rejects.toThrow()
    expect(next.cliOutput).toContain(message)
  }, 240_000)
})

// Every shape a destructuring pattern can take is rejected, whatever the
// declaration kind and any comment between `export` and the keyword: a renamed
// property (`{ x: dynamic }` still binds `dynamic`), a default value, an array
// pattern, a pattern binding a config next to a non-config name, two reserved
// names in one pattern, a `let` declaration, and the pages-style `config`
// object.
// @force-gate !dev
describe('reject-destructured-route-segment-configs binding variants', () => {
  const { next } = nextTestSetup({
    files: __dirname + '/fixtures/variants',
    skipStart: true,
  })

  it('should reject every binding shape and stay silent for other names', async () => {
    await expect(next.start()).rejects.toThrow()

    for (const name of [
      'dynamic',
      'revalidate',
      'preferredRegion',
      'instant',
      'fetchCache',
      'runtime',
      'experimental_ppr',
      'unstable_dynamicStaleTime',
      'maxDuration',
      'prefetch',
    ]) {
      expect(next.cliOutput).toContain(`export const ${name} = ...`)
    }

    // `config` is the pages-style object, so its message suggests the object
    // form rather than a single value.
    expect(next.cliOutput).toContain('export const config = { ... }')

    // The non-reserved name bound by the same pattern as `instant` is silent.
    expect(next.cliOutput).not.toContain('export const unrelated = ...')
  }, 240_000)
})

// Metadata convention files compile to route handlers and are read by the same
// readers, so a destructured config there is rejected as well.
// @force-gate !dev
describe('reject-destructured-route-segment-configs metadata convention', () => {
  const { next } = nextTestSetup({
    files: __dirname + '/fixtures/destructured-metadata',
    skipStart: true,
  })

  it('should reject a destructured config in a metadata convention file', async () => {
    await expect(next.start()).rejects.toThrow()
    expect(next.cliOutput).toContain('export const revalidate = ...')
  }, 240_000)
})

// A direct export of a reserved route segment config must keep working. The
// fixture uses `maxDuration` rather than `dynamic` so this control can stay
// active in every variant: `dynamic` is incompatible with Cache Components,
// and gating the control would not spare the deploy variant, where the flag
// comes from the platform config rather than the fixture. The fixture also
// binds a name that is not a route segment config by destructuring, so serving
// this page proves that pattern keeps building.
describe('reject-destructured-route-segment-configs allowed', () => {
  const { next } = nextTestSetup({
    files: __dirname + '/fixtures/allowed',
  })

  it('should build and serve a direct config export and a non-reserved pattern', async () => {
    const $ = await next.render$('/')
    expect($('p').text()).toBe('Hello')
  })
})
