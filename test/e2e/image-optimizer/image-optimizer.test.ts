import { join } from 'path'
import { nextTestSetup } from 'e2e-utils'
import { check } from 'next-test-utils'
import { cleanImagesDir, expectWidth, fsToJson, toQueryString } from './util'

// Preserve the file-wide deploy exclusion previously imposed by skipDeployment's it.only.
// @force-gate !deploy
describe('Image Optimizer', () => {
  describe('Server support for trailingSlash in next.config.js', () => {
    const { next } = nextTestSetup({
      files: join(__dirname, 'app'),
      nextConfig: {
        trailingSlash: true,
        images: {
          imageSizes: [8, 16, 32, 48, 64, 96, 128, 256, 384],
          qualities: [70, 75],
        },
      },
    })

    it('should return successful response for original loader', async () => {
      const query = { url: '/test.png', w: 8, q: 70 }
      const res = await next.fetch(`/_next/image/?${toQueryString(query)}`)
      expect(res.status).toBe(200)
    })
  })

  describe('Server support for headers in next.config.js', () => {
    const size = 96
    const { next, skipped, isNextDev } = nextTestSetup({
      files: join(__dirname, 'app'),
      nextConfig: {
        async headers() {
          return [
            {
              source: '/test.png',
              headers: [
                {
                  key: 'Cache-Control',
                  value: 'public, max-age=14400, must-revalidate',
                },
              ],
            },
          ]
        },
      },
    })
    if (skipped) return

    it('should set max-age header', async () => {
      const query = { url: '/test.png', w: size, q: 75 }
      const opts = { headers: { accept: 'image/webp' } }
      const res = await next.fetch(`/_next/image?${toQueryString(query)}`, opts)
      expect(res.status).toBe(200)
      expect(res.headers.get('Cache-Control')).toBe(
        `public, max-age=${isNextDev ? 0 : 14400}, must-revalidate`
      )
      expect(res.headers.get('Content-Disposition')).toBe(
        'attachment; filename="test.webp"'
      )

      const imagesDir = join(next.testDir, next.distDir, 'cache', 'images')
      await check(async () => {
        const files = await fsToJson(imagesDir)
        let found = false
        const maxAge = '14400'
        Object.keys(files).forEach((dir) => {
          if (
            Object.keys(files[dir]).some((file) => file.includes(`${maxAge}.`))
          ) {
            found = true
          }
        })
        return found ? 'success' : 'failed'
      }, 'success')
    })

    it('should not set max-age header when not matching next.config.js', async () => {
      const query = { url: '/test.jpg', w: size, q: 75 }
      const opts = { headers: { accept: 'image/webp' } }
      const res = await next.fetch(`/_next/image?${toQueryString(query)}`, opts)
      expect(res.status).toBe(200)
      expect(res.headers.get('Cache-Control')).toBe(
        `public, max-age=${isNextDev ? 0 : 14400}, must-revalidate`
      )
      expect(res.headers.get('Content-Disposition')).toBe(
        'attachment; filename="test.webp"'
      )
    })
  })

  describe('External rewrite support with for serving static content in images', () => {
    const { next, skipped, isNextDev } = nextTestSetup({
      files: join(__dirname, 'app'),
      nextConfig: {
        async rewrites() {
          return [
            {
              source: '/:base(next-js)/:rest*',
              destination:
                'https://assets.vercel.com/image/upload/v1538361091/repositories/:base/:rest*',
            },
          ]
        },
      },
    })
    if (skipped) return

    it('should return response when image is served from an external rewrite', async () => {
      const imagesDir = join(next.testDir, next.distDir, 'cache', 'images')
      await cleanImagesDir(imagesDir)

      const query = { url: '/next-js/next-js-bg.png', w: 64, q: 75 }
      const opts = { headers: { accept: 'image/webp' } }
      const res = await next.fetch(`/_next/image?${toQueryString(query)}`, opts)
      expect(res.status).toBe(200)
      expect(res.headers.get('Content-Type')).toBe('image/webp')
      expect(res.headers.get('Cache-Control')).toBe(
        `public, max-age=${isNextDev ? 0 : 31536000}, must-revalidate`
      )
      expect(res.headers.get('Vary')).toBe('Accept')
      expect(res.headers.get('Content-Disposition')).toBe(
        'attachment; filename="next-js-bg.webp"'
      )

      await check(async () => {
        const files = await fsToJson(imagesDir)
        let found = false
        const maxAge = '31536000'
        Object.keys(files).forEach((dir) => {
          if (
            Object.keys(files[dir]).some((file) => file.includes(`${maxAge}.`))
          ) {
            found = true
          }
        })
        return found ? 'success' : 'failed'
      }, 'success')
      await expectWidth(res, 64)
    })
  })
})
