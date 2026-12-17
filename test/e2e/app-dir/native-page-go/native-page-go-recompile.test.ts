import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

// Dev-only: editing page.go must rebuild the Go worker and serve the new
// tree without a server restart.
// @force-gate dev && turbopack && !deploy
describe('native-page-go recompile', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })
  const coldGoBuildTimeout = 180_000

  it(
    'rebuilds the Go page worker after page.go changes',
    async () => {
      const initial = await next.fetch('/go')
      expect(initial.status).toBe(200)
      expect(await initial.text()).toContain('go-page:root')

      await next.patchFile('app/go/page.go', (source) =>
        source.replace('go-page:root', 'go-page:root-edited')
      )

      await retry(async () => {
        const response = await next.fetch('/go')
        expect(response.status).toBe(200)
        expect(await response.text()).toContain('go-page:root-edited')
      }, 30_000)
    },
    coldGoBuildTimeout
  )
})
