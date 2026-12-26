import type { NextConfig } from 'next'

const nextConfig: NextConfig = {
  experimental: { turbopackPluginRuntimeStrategy: 'workerThreads' },
  turbopack: {
    rules: {
      '*.txt': { loaders: ['./text-loader.cjs'], as: '*.js' },
    },
  },
}

export default nextConfig
