import type { NextConfig } from 'next'

const nextConfig: NextConfig = {
  turbopack: {
    rules: {
      '*.css': {
        loaders: ['./css-loader.js'],
        as: '*.css',
      },
    },
  },
}

export default nextConfig

