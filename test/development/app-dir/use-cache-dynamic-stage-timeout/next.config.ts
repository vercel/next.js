import type { NextConfig } from 'next'

const config: NextConfig = {
  cacheComponents: true,
  experimental: { useCacheTimeout: 1 },
}

export default config
