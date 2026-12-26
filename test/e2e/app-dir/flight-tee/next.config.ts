import type { NextConfig } from 'next'

const nextConfig: NextConfig = {
  experimental: {
    flightTee: true,
  },
}

export default nextConfig
