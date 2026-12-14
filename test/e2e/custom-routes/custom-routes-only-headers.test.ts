import { isNextDev } from 'e2e-utils'
import { setupCustomRoutesSoloTypes } from '../custom-routes-solo-types-test-utils'

// Deploy mode exclusion: This suite starts an HTTP server on a local port and
// patches that port into next.config.js, which a deployment can't reach.
// @force-gate !deploy
describe('Custom routes solo types', () => {
  const next = setupCustomRoutesSoloTypes(__dirname)

  it('should work with just headers', async () => {
    const content = await next.readFile('next.config.js')
    await next.patchFile(
      'next.config.js',
      content.replace(/(async (?:redirects|rewrites))/g, '$1s')
    )
    try {
      if (!isNextDev) {
        await next.build()
      }
      await next.start()

      const res = await next.fetch('/add-header')
      const res2 = await next.fetch('/docs/github', { redirect: 'manual' })
      const res3 = await next.fetch('/hello-world')

      expect(res.headers.get('x-custom-header')).toBe('hello world')
      expect(res.headers.get('x-another-header')).toBe('hello again')

      expect(res2.status).toBe(404)
      expect(res3.status).toBe(404)
    } finally {
      await next.stop()
      await next.patchFile('next.config.js', content)
    }
  })
})
