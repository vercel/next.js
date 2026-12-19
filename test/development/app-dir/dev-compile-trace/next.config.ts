import type { NextConfig } from 'next'

const nextConfig: NextConfig = {
  logging: process.env.TEST_DISABLE_LOGGING === '1' ? false : undefined,
}

export default nextConfig
