import type { NextConfig } from 'next'

const nextConfig: NextConfig = {
  experimental: {
    agentVerification: true,
    requestInsights: true,
  },
}

export default nextConfig
