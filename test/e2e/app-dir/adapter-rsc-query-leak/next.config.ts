import type { NextConfig } from 'next'

const nextConfig: NextConfig = {
  cacheComponents: true,
  partialPrefetching: false,
  // Exercise the prerender bypass with ordinary browser requests, not only
  // draft mode.
  htmlLimitedBots: /.*/,
  experimental: {
    optimisticRouting: true,
  },
}

export default nextConfig
