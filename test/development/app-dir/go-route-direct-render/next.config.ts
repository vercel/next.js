import type { NextConfig } from 'next'

const nextConfig: NextConfig = {
  watchOptions: { pollIntervalMs: 50 },
  experimental: { goRoutes: true },
}

export default nextConfig
