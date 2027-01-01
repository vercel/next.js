import type { NextConfig } from 'next'

const nextConfig: NextConfig = {
  experimental: {
    staticGenerationAdaptive: true,
    cpus: 2,
  },
}

export default nextConfig
