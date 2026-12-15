import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

// Dev-only: editing layout.go must rebuild the Go worker and serve the new
// tree without a server restart. Cache Components static shells and deploy
// runs are excluded for the same reasons as the main suite.
// @force-gate dev && turbopack && !cacheComponents && !deploy
describe('native-layout-go recompile', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })
  const coldGoBuildTimeout = 180_000

  it(
    'rebuilds the Go layout worker after layout.go changes',
    async () => {
      const initial = await next.fetch('/')
      expect(initial.status).toBe(200)
      expect(await initial.text()).toContain('Go Layout')

      await next.patchFile('app/layout.go', (source) =>
        source.replace('Go Layout', 'Go Layout Edited')
      )

      await retry(async () => {
        const response = await next.fetch('/')
        expect(response.status).toBe(200)
        expect(await response.text()).toContain('Go Layout Edited')
      }, 30_000)
    },
    coldGoBuildTimeout
  )
})
