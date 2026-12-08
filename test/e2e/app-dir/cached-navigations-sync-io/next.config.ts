import type { NextConfig } from 'next'

const nextConfig: NextConfig = {
  cacheComponents: true,
  // PPF is controlled by the test variant
  // partialPrefetching: ...,
}

export default nextConfig
