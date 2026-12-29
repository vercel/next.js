import { nextTestSetup } from 'e2e-utils'
import type { NextConfig } from 'next'

const SIDE_BY_SIDE = 100
const STACKED = 200

describe('image-response-legacy-compatibility', () => {
  describe.each<{
    name: string
    imageResponseLegacyCompatibility?: NonNullable<
      NextConfig['experimental']
    >['imageResponseLegacyCompatibility']
    expectedHeight: number
  }>([
    {
      name: 'without config, uses the legacy layout',
      expectedHeight: SIDE_BY_SIDE,
    },
    {
      name: 'with an option set, uses its value',
      imageResponseLegacyCompatibility: { display: 'browser' },
      expectedHeight: STACKED,
    },
    {
      name: 'with another option set, keeps the legacy defaults',
      imageResponseLegacyCompatibility: { svgSize: 'browser' },
      expectedHeight: SIDE_BY_SIDE,
    },
    {
      name: 'with false, uses the new defaults',
      imageResponseLegacyCompatibility: false,
      expectedHeight: STACKED,
    },
  ])('$name', ({ imageResponseLegacyCompatibility, expectedHeight }) => {
    const { next } = nextTestSetup({
      files: __dirname,
      nextConfig:
        imageResponseLegacyCompatibility === undefined
          ? undefined
          : { experimental: { imageResponseLegacyCompatibility } },
    })

    it('renders the expected layout', async () => {
      const res = await next.fetch('/image')
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toBe('image/png')
      // The height is a big-endian uint32 in the PNG's IHDR chunk.
      const height = Buffer.from(await res.arrayBuffer()).readUInt32BE(20)
      expect(height).toBe(expectedHeight)
    })

    it('lets experimental.imageResponse override the config per image', async () => {
      for (const path of ['/image-override-option', '/image-override-false']) {
        const res = await next.fetch(path)
        expect(res.status).toBe(200)
        expect(res.headers.get('content-type')).toBe('image/png')
        const height = Buffer.from(await res.arrayBuffer()).readUInt32BE(20)
        expect(height).toBe(STACKED)
      }
    })
  })
})
