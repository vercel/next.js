import { nextTestSetup } from 'e2e-utils'

// The Suspense boundaries in this app hold ~25 KB of HTML, more than React's
// default progressive chunk size of 12,800 bytes.
const revealScript = /\$RC\("B:\d+","S:\d+"\)/g

const baseConfig = { cacheComponents: true, partialPrefetching: true }

describe('experimental.progressiveChunkSize', () => {
  describe('when unset', () => {
    const { next } = nextTestSetup({
      files: __dirname,
      nextConfig: baseConfig,
    })

    it('outlines a large boundary in a prerendered page', async () => {
      const html = await next.render('/prerendered')
      const $ = await next.render$('/prerendered')

      expect($('#fallback')).toHaveLength(1)
      expect($('#large-list').closest('div[hidden]')).toHaveLength(1)
      expect(html.match(revealScript)).toHaveLength(1)
    })

    it('outlines a large boundary in a dynamic render', async () => {
      const $ = await next.render$('/dynamic')

      expect($('#fallback')).toHaveLength(1)
    })
  })

  describe('when set above the boundary size', () => {
    const { next } = nextTestSetup({
      files: __dirname,
      nextConfig: {
        ...baseConfig,
        experimental: { progressiveChunkSize: 100_000 },
      },
    })

    it('writes a large boundary in place in a prerendered page', async () => {
      const html = await next.render('/prerendered')
      const $ = await next.render$('/prerendered')

      expect($('#fallback')).toHaveLength(0)
      expect($('#large-list li')).toHaveLength(500)
      expect($('#large-list').closest('div[hidden]')).toHaveLength(0)
      expect(html).not.toMatch(revealScript)
    })

    it('writes a large boundary in place in a dynamic render', async () => {
      const html = await next.render('/dynamic')
      const $ = await next.render$('/dynamic')

      expect($('#fallback')).toHaveLength(0)
      expect($('#large-list li')).toHaveLength(500)
      // Only the boundary around the dynamic hole is still revealed by script.
      expect(html.match(revealScript)).toHaveLength(1)
    })
  })
})
