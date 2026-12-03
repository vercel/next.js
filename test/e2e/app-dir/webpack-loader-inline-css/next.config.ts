import type { NextConfig } from 'next'

const nextConfig: NextConfig = {
  turbopack: {
    rules: {
      '*.renamed-css': { loaders: ['./loaders/recolor.cjs'], as: '*.css' },
    },
  },
}

export default nextConfig
