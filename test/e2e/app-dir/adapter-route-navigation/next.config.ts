import type { NextConfig } from 'next'

const nextConfig: NextConfig = {
  basePath: '/base',
  cacheComponents: true,
  partialPrefetching: false,
  experimental: {
    cachedNavigations: true,
    optimisticRouting: true,
    prefetchInlining: false,
  },
}

export default nextConfig
