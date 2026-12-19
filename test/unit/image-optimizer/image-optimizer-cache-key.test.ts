/* eslint-env jest */
import { createHash } from 'crypto'
import { ImageOptimizerCache } from 'next/dist/server/image-optimizer'

describe('ImageOptimizerCache.getCacheKey', () => {
  it('hashes the versioned image parameters as a JSON array', () => {
    const cacheKey = ImageOptimizerCache.getCacheKey({
      href: '/images/product-1.png',
      width: 640,
      quality: 75,
      mimeType: 'image/webp',
    })

    expect(cacheKey).toBe(
      createHash('sha256')
        .update('[5,"/images/product-1.png",640,75,"image/webp"]')
        .digest('base64url')
    )
  })
})
