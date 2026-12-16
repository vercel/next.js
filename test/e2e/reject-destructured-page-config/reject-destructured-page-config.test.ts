import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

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

// The destructured pages config is reported by the TypeScript static analysis,
// which the build runs for both bundlers. In development it is only reached by
// the webpack dev server: Turbopack reads the pages `config` export in its Rust
// pipeline, which is not part of this change, so `next dev` (Turbopack) still
// ignores a destructured pages config.
//
// The body is left running under Turbopack development as a known failure
// (`@gate !turbopack` inverts the expectation there) rather than skipped, so the
// suite fails the day `next dev` starts reporting the diagnostic and this gate
// can be deleted. `@force-gate dev` keeps the dev-server body out of the
// production runs, where the build itself fails (suite below).
// @force-gate dev
// @gate !turbopack
describe('reject-destructured-page-config in development', () => {
  const { next } = nextTestSetup({
    files: __dirname + '/fixtures/destructured',
  })

  it('should error when the page config is destructured', async () => {
    // The config is read when the page is compiled, so request it first.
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
  }, 240_000)
})

describe('reject-destructured-page-config allowed', () => {
  const { next } = nextTestSetup({
    files: __dirname + '/fixtures/allowed',
  })

  it('should build and serve a direct page config export', async () => {
    const $ = await next.render$('/')
    expect($('p').text()).toBe('Hello')
  })
})
