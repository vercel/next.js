import type { NextConfig } from 'next'

const nextConfig: NextConfig = {
  turbopack: {
    rules: {
      '*.customts': { type: 'typescript' },
      '*.customjs': { type: 'ecmascript' },
    },
  },
}

export default nextConfig
