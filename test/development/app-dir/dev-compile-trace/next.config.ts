import type { NextConfig } from 'next'

const nextConfig: NextConfig = {
  logging: process.env.TEST_DISABLE_LOGGING === '1' ? false : undefined,
  experimental: {
    requestInsights: process.env.TEST_ENABLE_REQUEST_INSIGHTS === '1',
  },
}

export default nextConfig
