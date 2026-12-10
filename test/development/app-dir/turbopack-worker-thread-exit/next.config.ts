import type { NextConfig } from 'next'

const nextConfig: NextConfig = {
  experimental: {
    turbopackPluginRuntimeStrategy: 'workerThreads',
  },
  turbopack: {
    rules: {
      '*.probe': {
        as: '*.js',
        loaders: [require.resolve('./exit-loader.js')],
      },
    },
  },
}

export default nextConfig
