import type { NextConfig } from 'next'

const nextConfig: NextConfig = {
  turbopack: {
    rules: {
      '*.data': {
        as: '*.js',
        type: 'ecmascript',
      },
    },
  },
}

export default nextConfig
