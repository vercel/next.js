import type { NextConfig } from 'next'

const nextConfig: NextConfig = {
  cacheComponents: true,
  cacheHandler:
    process.env.NEXT_TEST_MODE === 'start'
      ? require.resolve('./incremental-cache-handler')
      : undefined,
  partialPrefetching: true,
}

export default nextConfig
