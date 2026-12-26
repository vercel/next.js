import { nextTestSetup } from 'e2e-utils'
import { gate, getRedboxSource, retry, waitForRedbox } from 'next-test-utils'

// The full message is:
//   Route segment config "config" cannot be destructured. Use `export const
//   config = { ... }` instead.
// `cliOutput` prints the serialized error, so its quotes and backticks are
// escaped there. Assert on the part that is not escaped.
const message = 'cannot be destructured. Use'

// `config` is the legacy config object, so the message suggests the object form.
// Braces and words survive the escaping `cliOutput` applies to the serialized
// error, unlike the backticks around them.
const suggestion = 'export const config = { ... }'

// In development the diagnostic comes from the dev server rather than from the
// build: the webpack dev server runs the TypeScript static analysis, and
// `next dev` (Turbopack) reads the same `config` export in its Rust pipeline
// (`crates/next-core/src/segment_config.rs`), which reports the destructuring
// as well. `@force-gate dev` keeps this dev-server body out of the production
// runs, where the build itself fails (suite below).
// @force-gate dev
describe('reject-destructured-page-config in development', () => {
  const { next } = nextTestSetup({
    files: __dirname + '/fixtures/destructured',
  })

  it('should error when the page config is destructured', async () => {
    if (await gate('turbopack')) {
      // Turbopack reports the parse issue together with the compilation of the
      // page, so the diagnostic reaches the browser instead of the dev server's
      // stdout.
      const browser = await next.browser('/')
      await waitForRedbox(browser)
      await retry(async () => {
        expect(await getRedboxSource(browser)).toContain(message)
        expect(await getRedboxSource(browser)).toContain(suggestion)
      })
      return
    }

    // The webpack dev server reads the page's static info while building the
    // entry and logs the diagnostic.
    await next.render('/')
    await retry(async () => {
      expect(next.cliOutput).toContain(message)
      expect(next.cliOutput).toContain(suggestion)
    })
  }, 240_000)
})

// @force-gate !dev
describe('reject-destructured-page-config', () => {
  const { next } = nextTestSetup({
    files: __dirname + '/fixtures/destructured',
    skipStart: true,
  })

  it('should fail the build when the page config is destructured', async () => {
    await expect(next.start()).rejects.toThrow()
    expect(next.cliOutput).toContain(message)
    expect(next.cliOutput).toContain(suggestion)
    // A `let` declaration is reported as well.
    expect(next.cliOutput).toContain('export const maxDuration = ...')
  }, 240_000)
})

describe('reject-destructured-page-config allowed', () => {
  const { next } = nextTestSetup({
    files: __dirname + '/fixtures/allowed',
  })

  it('should build and serve a direct page config and app-only names', async () => {
    const $ = await next.render$('/')
    expect($('p').text()).toBe('Hello')
  })
})
