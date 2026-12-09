import type { NextConfig } from 'next'

// `"use cache"` requires Cache Components. Durable entries enable the hashed
// cache subtree this test checks.
const nextConfig: NextConfig = {
  cacheComponents: true,
  experimental: {
    durableUseCacheEntries: true,
  },
}

export default nextConfig
