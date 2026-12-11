import { nextTestSetup } from 'e2e-utils'
import { retry, waitFor } from 'next-test-utils'

describe('not-found-ensure-static', () => {
  const { next, isNextDev } = nextTestSetup({
    files: __dirname,
  })

  it.each(['/missing', '/missing-default'])(
    'renders the 404 page for %s',
    async (pathname) => {
      const res = await next.fetch(pathname)
      expect(res.status).toBe(404)
    }
  )

  if (isNextDev) {
    it.each(['/missing', '/missing-default'])(
      'does not log a validation error when %s calls notFound()',
      async (pathname) => {
        // The validation render runs in the background after the response.
        await next.fetch(pathname)

        await retry(async () => {
          expect(next.cliOutput).toContain(`GET ${pathname} 404`)
        })
        // There's no positive signal for the background validation finishing,
        // so give it time to log before asserting the absence of errors.
        await waitFor(2000)

        expect(next.cliOutput).not.toContain('did not produce a static shell')
        expect(next.cliOutput).not.toContain('Could not validate `instant`')
      }
    )
  }
})
