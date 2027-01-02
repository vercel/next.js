import type { NextConfig } from 'next'

const nextConfig: NextConfig = {
  turbopack: {
    rules: {
      '*.webp': {
        condition: { query: '?marker' },
        type: 'asset',
      },
    },
  },
}

export default nextConfig
