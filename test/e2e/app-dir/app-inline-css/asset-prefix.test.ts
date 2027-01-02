import { FileRef, nextTestSetup } from 'e2e-utils'
import { join } from 'path'

describe('app dir - css - experimental inline css with assetPrefix', () => {
  const { next, isNextDev } = nextTestSetup({
    files: {
      app: new FileRef(join(__dirname, 'app')),
    },
    nextConfig: {
      assetPrefix: 'https://example.vercel.sh',
      experimental: {
        inlineCss: true,
      },
    },
  })

  ;(isNextDev ? describe.skip : describe)('Production only', () => {
    it('should prefix inlined font url() with assetPrefix', async () => {
      const $ = await next.render$('/')

      const styles = $('style')
        .toArray()
        .map((style) => $(style).text())
        .join('\n')
      const fontUrls = [...styles.matchAll(/url\(\s*['"]?([^'")]+)['"]?\s*\)/g)]
        .map(([, url]) => url)
        .filter((url) => url.split('?')[0].endsWith('.woff2'))

      expect(fontUrls.length).toBeGreaterThan(0)
      for (const url of fontUrls) {
        expect(url).toStartWith('https://example.vercel.sh/_next/static/')
      }
    })
  })
})
