import type { NextConfig } from 'next'

const nextConfig: NextConfig = {
  cacheComponents: false,
  experimental: {
    exposeTestingApiInProductionBuild: true,
  },
}

export default nextConfig
