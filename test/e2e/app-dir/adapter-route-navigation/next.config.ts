import type { NextConfig } from 'next'

const nextConfig: NextConfig = {
  basePath: '/base',
  cacheComponents: true,
  partialPrefetching: false,
  experimental: {
    optimisticRouting: true,
    prefetchInlining: false,
  },
}

export default nextConfig
