import type { NextConfig } from 'next'

const nextConfig: NextConfig = {
  experimental: {
    // `auto` uses worker threads, except on affected Node.js versions, where
    // the test is skipped by its `turbopackWorkerThreads` gate.
    turbopackPluginRuntimeStrategy: 'auto',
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
