import type { NextConfig } from 'next'

const nextConfig: NextConfig = {
  cacheComponents: process.env.__NEXT_TEST_AXIS !== 'A',
  partialPrefetching: process.env.__NEXT_TEST_AXIS !== 'A',
  skipProxyUrlNormalize: true,
  // The test patches the testing API opt-in into this block.
  experimental: {},
}
export default nextConfig
