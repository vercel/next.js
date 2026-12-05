import type { NextConfig } from 'next'

const nextConfig: NextConfig = {
  // Exercise the supported polling path in environments without native watch events.
  watchOptions: { pollIntervalMs: 50 },
  experimental: {
    rustRoutes: true,
    // The app also holds a route.go, to check that both languages are served at once.
    goRoutes: true,
  },
  async rewrites() {
    return [
      { source: '/alias/:id', destination: '/items/:id?q=rewritten' },
      { source: '/blog-alias/:slug*', destination: '/blog/:slug*' },
    ]
  },
}

export default nextConfig
