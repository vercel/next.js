import { nextTestSetup } from 'e2e-utils'
import { retry, waitForRedbox } from 'next-test-utils'
import stripAnsi from 'strip-ansi'

describe('use-worker-invalid-exports', () => {
  const { next, isNextDev } = nextTestSetup({
    files: __dirname,
    // The build fails.
    skipStart: process.env.NEXT_TEST_MODE !== 'dev',
  })

  let didBuild = false

  // In development the error is reported when the page is compiled. Otherwise
  // it fails the build, which reports the errors of all pages at once.
  async function compile(pathname: string): Promise<void> {
    if (isNextDev) {
      const browser = await next.browser(pathname)
      await waitForRedbox(browser)
    } else if (!didBuild) {
      didBuild = true
      await expect(next.start()).rejects.toThrow()
    }
  }

  it('should error when a "use worker" module exports something that is not an async function', async () => {
    await compile('/')

    await retry(async () => {
      const output = stripAnsi(next.cliOutput)
      expect(output).toContain(
        'Only async functions can be exported from a "use worker" module'
      )
      expect(output).toContain('"notAsync" is not an async function.')
      expect(output).toContain('"value" is not an async function.')
      expect(output).toContain('"generator" is not an async function.')
      expect(output).toContain('Re-exports are not supported.')
      expect(output).not.toContain('"valid" is not an async function.')
    })
  })

  it('should error when "use worker" is combined with "use client"', async () => {
    await compile('/combined')

    await retry(async () => {
      expect(stripAnsi(next.cliOutput)).toContain(
        'The "use worker" directive can\'t be combined with "use client" in the same module.'
      )
    })
  })

  it('should error when a function with the directive is not an async function', async () => {
    await compile('/inline')

    await retry(async () => {
      const output = stripAnsi(next.cliOutput)
      expect(output).toContain(
        'Only async functions can use the "use worker" directive'
      )
      expect(output).toContain(
        'The "use worker" directive is not supported in methods.'
      )
    })
  })
})
