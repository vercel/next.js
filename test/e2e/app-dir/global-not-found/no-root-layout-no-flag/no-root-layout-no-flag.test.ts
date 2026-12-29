import { nextTestSetup } from 'e2e-utils'
import stripAnsi from 'strip-ansi'

// Flagless app/global-not-found activation and the root not-found warning are Turbopack-only.
;(process.env.IS_TURBOPACK_TEST ? describe : describe.skip)(
  'global-not-found - no-root-layout without experimental flag',
  () => {
    const { next } = nextTestSetup({
      files: __dirname,
    })

    it('renders global-not-found for 404 without experimental.globalNotFound and does not warn', async () => {
      const res = await next.fetch('/does/not/exist')
      expect(res.status).toBe(404)
      const html = await res.text()
      expect(html).toContain('data-global-not-found="true"')
      expect(html).toContain('custom global not found')
      expect(stripAnsi(next.cliOutput)).not.toContain('without a root layout')
    })
  }
)
