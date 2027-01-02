import type { NextConfig } from 'next'

const nextConfig: NextConfig = {
  experimental: {
    staticGenerationAdaptive: true,
  },
}

export default nextConfig
