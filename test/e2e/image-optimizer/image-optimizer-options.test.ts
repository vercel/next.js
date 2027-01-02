import { join } from 'path'
import { nextTestSetup } from 'e2e-utils'
import { expectWidth, toQueryString } from './util'

const largeSize = 1080

// Preserve the file-wide deploy exclusion previously imposed by skipDeployment's it.only.
// @force-gate !deploy
describe('Image Optimizer', () => {
  describe('next.config.js cloudinary loader', () => {
    const { next, skipped } = nextTestSetup({
      files: join(__dirname, 'app'),
      nextConfig: {
        images: {
          loader: 'cloudinary',
          path: 'https://example.com/act123/',
        },
      },
    })
    if (skipped) return

    it('should 404 when loader is not default', async () => {
      const size = 384
      const query = { w: size, q: 90, url: '/test.svg' }
      const opts = { headers: { accept: 'image/webp' } }
      const res = await next.fetch(`/_next/image?${toQueryString(query)}`, opts)
      expect(res.status).toBe(404)
    })
  })

  describe('images.unoptimized in next.config.js', () => {
    const { next, skipped } = nextTestSetup({
      files: join(__dirname, 'app'),
      nextConfig: {
        images: { unoptimized: true },
      },
    })
    if (skipped) return

    it('should 404 when unoptimized', async () => {
      const size = 384
      const query = { w: size, q: 75, url: '/test.jpg' }
      const opts = { headers: { accept: 'image/webp' } }
      const res = await next.fetch(`/_next/image?${toQueryString(query)}`, opts)
      expect(res.status).toBe(404)
    })
  })

  describe('experimental.imgOptMaxInputPixels in next.config.js', () => {
    const { next, skipped } = nextTestSetup({
      files: join(__dirname, 'app'),
      nextConfig: {
        experimental: { imgOptMaxInputPixels: 100 },
      },
    })
    if (skipped) return

    it('should fallback to source image when input exceeds imgOptMaxInputPixels', async () => {
      const size = 256
      const query = { w: size, q: 75, url: '/test.jpg' }
      const opts = { headers: { accept: 'image/webp' } }
      const res = await next.fetch(`/_next/image?${toQueryString(query)}`, opts)
      expect(res.status).toBe(200)
      expect(res.headers.get('Content-Type')).toBe('image/jpeg')
    })
  })

  describe('experimental.imgOptMaxPngChunksBeforeIdat in next.config.js', () => {
    const { next, skipped } = nextTestSetup({
      files: join(__dirname, 'app'),
      nextConfig: {
        experimental: { imgOptMaxPngChunksBeforeIdat: 3 },
      },
    })
    if (skipped) return

    it('rejects a PNG with more chunks before IDAT than the configured limit', async () => {
      const query = { w: 256, q: 75, url: '/test.png' }
      const res = await next.fetch(`/_next/image?${toQueryString(query)}`)
      expect(res.status).toBe(400)
      expect(await res.text()).toBe('Invalid PNG: too many chunks')
    })
  })

  // Only development accepts the implicit blur-placeholder width and quality.
  // @gate dev
  describe('dev support for dynamic blur placeholder', () => {
    const { next, skipped } = nextTestSetup({
      files: join(__dirname, 'app'),
      nextConfig: {
        images: {
          deviceSizes: [largeSize],
          imageSizes: [],
        },
      },
    })
    if (skipped) return

    it('should support width 8 per BLUR_IMG_SIZE with next dev', async () => {
      const query = { url: '/test.png', w: 8, q: 70 }
      const opts = { headers: { accept: 'image/webp' } }
      const res = await next.fetch(`/_next/image?${toQueryString(query)}`, opts)
      expect(res.status).toBe(200)
      await expectWidth(res, 320)
    })
  })
})
