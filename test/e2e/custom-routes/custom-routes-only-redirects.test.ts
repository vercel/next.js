import { isNextDev } from 'e2e-utils'
import { setupCustomRoutesSoloTypes } from '../custom-routes-solo-types-test-utils'

// Deploy mode exclusion: This suite starts an HTTP server on a local port and
// patches that port into next.config.js, which a deployment can't reach.
// @force-gate !deploy
describe('Custom routes solo types', () => {
  const next = setupCustomRoutesSoloTypes(__dirname)

  it('should work with just redirects', async () => {
    const content = await next.readFile('next.config.js')
    await next.patchFile(
      'next.config.js',
      content.replace(/(async (?:rewrites|headers))/g, '$1s')
    )
    try {
      if (!isNextDev) {
        await next.build()
      }
      await next.start()

      const res = await next.fetch('/add-header')
      const res2 = await next.fetch('/docs/github', { redirect: 'manual' })
      const res3 = await next.fetch('/hello world')

      expect(res.headers.get('x-custom-header')).toBeFalsy()
      expect(res.headers.get('x-another-header')).toBeFalsy()

      const { pathname } = new URL(res2.headers.get('location'), res2.url)
      expect(res2.status).toBe(301)
      expect(pathname).toBe('/docs/v2/advanced/now-for-github')

      expect(res3.status).toBe(404)
    } finally {
      await next.stop()
      await next.patchFile('next.config.js', content)
    }
  })
})
