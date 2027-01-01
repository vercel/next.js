import type { NextConfig } from 'next'

const nextConfig: NextConfig = {
  cacheComponents: true,
  experimental: {
    cpus: 3,
    staticGenerationMinPagesPerWorker: 10,
    staticGenerationMaxConcurrency: 2,
  },
}

export default nextConfig
