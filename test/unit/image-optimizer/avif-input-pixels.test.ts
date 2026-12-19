/* eslint-env jest */
import {
  canDecodeAvif,
  getSharp,
  imageOptimizer,
} from 'next/dist/server/image-optimizer'

const nextConfig = {
  experimental: {
    imgOptConcurrency: null,
    imgOptMaxInputPixels: 67_108_864,
    imgOptSequentialRead: null,
    imgOptTimeoutInSeconds: 7,
  },
  images: { dangerouslyAllowSVG: false, minimumCacheTTL: 60 },
}

// AVIF sources are passed through untouched when the bundled libheif is not
// safe to decode, so the pixel limit only applies when it is.
const describeWithAvifDecode = canDecodeAvif(null) ? describe : describe.skip

describeWithAvifDecode('imgOptMaxInputPixels for AVIF sources', () => {
  it('passes through an avif source over a quarter of imgOptMaxInputPixels', async () => {
    // One pixel row over 67,108,864 / 4 = 4,096 x 4,096, and under 600 bytes.
    // 8-bit 4:2:0 keeps the encode at ~250 MB above baseline RSS (10- or
    // 12-bit needs ~600 MB). The pixel limit rejects it before libheif
    // decodes it.
    const buffer = await getSharp(null)({
      create: { width: 4096, height: 4097, channels: 3, background: '#000' },
    })
      .avif({ bitdepth: 8, chromaSubsampling: '4:2:0', effort: 0 })
      .toBuffer()

    const result = await imageOptimizer(
      { buffer, contentType: null, cacheControl: null, etag: 'source-etag' },
      { href: '/huge.avif', width: 64, quality: 75, mimeType: 'image/webp' },
      nextConfig,
      {}
    )

    expect(result.buffer).toBe(buffer)
    expect(result.contentType).toBe('image/avif')
    expect(result.etag).toBe('source-etag')
    expect(String(result.error)).toContain('exceeds pixel limit')
  })
})
