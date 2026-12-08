import type { NextConfig } from 'next'

const nextConfig: NextConfig = {
  cacheComponents: true,
  partialPrefetching: true,
  experimental: {
    goImports: true,
    // Only for app/provision-go/route.go so Vercel's builder provisions Go.
    goRoutes: true,
  },
}

export default nextConfig
