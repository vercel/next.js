import type { NextConfig } from 'next'

const nextConfig: NextConfig = {
  cacheComponents: true,
  partialPrefetching: true,
  experimental: {
    nativeRscRuntime: true,
    // For app/provision-go/route.go; see the TODO there.
    goRoutes: true,
  },
}

export default nextConfig
