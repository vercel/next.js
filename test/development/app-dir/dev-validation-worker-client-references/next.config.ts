import type { NextConfig } from 'next'

const nextConfig: NextConfig = {
  cacheComponents: true,
  experimental: {
    devValidationWorker: true,
  },
}

export default nextConfig
