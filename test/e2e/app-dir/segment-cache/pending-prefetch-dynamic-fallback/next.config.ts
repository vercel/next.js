import type { NextConfig } from 'next'

const nextConfig: NextConfig = {
  // Without Cache Components, an on-demand ISR page is prefetched per
  // segment. This suite simulates a server that does not serve per-segment
  // responses for such a page (as Vercel does for on-demand ISR routes),
  // by intercepting the segment prefetch request.
  cacheComponents: false,
  experimental: {
    optimisticRouting: true,
    cachedNavigations: false,
  },
}

export default nextConfig
