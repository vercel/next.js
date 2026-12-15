import { nextTestSetup, isNextDeploy } from 'e2e-utils'
import sizeOf from 'image-size'

// The image optimizer only decodes AVIF input when the installed sharp bundles
// a libheif it can use. Otherwise it serves the AVIF without optimizing it.
function isAvifInputOptimizable(): boolean {
  const { canDecodeAvif } =
    require('next/dist/server/image-optimizer') as typeof import('next/dist/server/image-optimizer')
  return canDecodeAvif(null)
}

describe('image-optimizer-sanitize-exif', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  function fetchImage(file: string) {
    const query = new URLSearchParams({ url: `/${file}`, w: '64', q: '75' })
    return next.fetch(`/_next/image?${query}`, {
      headers: { accept: 'image/webp' },
      signal: AbortSignal.timeout(5000),
    })
  }

  // Each 16x32 fixture has Orientation=6 and an EXIF/GPS IFD cycle.
  it.each(['jpeg', 'jpeg-big-endian', 'png', 'webp', 'avif'])(
    'optimizes %s with cyclic EXIF and preserves orientation',
    async (format) => {
      const res = await fetchImage(
        `exif-cycle-${format}.${format.startsWith('jpeg') ? 'jpg' : format}`
      )
      expect(res.status).toBe(200)
      if (format === 'avif' && (isNextDeploy || !isAvifInputOptimizable())) {
        // Vercel's image CDN passes AVIF sources through unchanged, and so
        // does the image optimizer when it cannot decode AVIF.
        expect(res.headers.get('content-type')).toBe('image/avif')
        return
      }
      expect(res.headers.get('content-type')).toBe('image/webp')
      expect(sizeOf(Buffer.from(await res.arrayBuffer()))).toMatchObject({
        width: 32,
        height: 16,
        type: 'webp',
      })
    }
  )

  async function expectRotatedJpeg(fixture: string) {
    const res = await fetchImage(fixture)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('image/webp')
    expect(sizeOf(Buffer.from(await res.arrayBuffer()))).toMatchObject({
      width: 32,
      height: 16,
      type: 'webp',
    })
  }

  // TODO: Enable the next two cases once Vercel's image CDN preserves their orientation.
  const itUnlessDeployed = isNextDeploy ? it.skip : it
  itUnlessDeployed(
    'optimizes exif-orientation-long-big-endian.jpg and preserves orientation',
    async () => {
      await expectRotatedJpeg('exif-orientation-long-big-endian.jpg')
    }
  )

  itUnlessDeployed(
    'optimizes exif-orientation-no-next-ifd.jpg and preserves orientation',
    async () => {
      await expectRotatedJpeg('exif-orientation-no-next-ifd.jpg')
    }
  )

  it('optimizes exif-orientation-sshort-big-endian.jpg and preserves orientation', async () => {
    await expectRotatedJpeg('exif-orientation-sshort-big-endian.jpg')
  })

  it('does not invent orientation from a truncated value array', async () => {
    const res = await fetchImage('exif-orientation-truncated-array.jpg')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('image/webp')
    expect(sizeOf(Buffer.from(await res.arrayBuffer()))).toMatchObject({
      width: 16,
      height: 32,
      type: 'webp',
    })
  })

  // The fixture keeps its EXIF in a `mini` box, which cannot be sanitized.
  it('serves an AVIF with cyclic EXIF in a mini box without optimizing it', async () => {
    const res = await fetchImage('exif-cycle-avif-mini.avif')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('image/avif')
  })
})
