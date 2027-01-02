import type { NextConfig } from 'next'

const nextConfig: NextConfig = {
  experimental: {
    turbopackPluginRuntimeStrategy: process.env
      .TEST_TURBOPACK_PLUGIN_RUNTIME_STRATEGY as
      | 'childProcesses'
      | 'workerThreads',
  },
  turbopack: {
    rules: {
      '*.probe': {
        as: '*.js',
        loaders: ['./probe-loader.js'],
      },
    },
  },
}

export default nextConfig
