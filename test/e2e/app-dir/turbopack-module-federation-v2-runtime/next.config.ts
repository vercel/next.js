import type { NextConfig } from 'next'

const nextConfig: NextConfig = {
  experimental: {
    turbopackModuleFederation: {
      implementation: process.env.MF_RUNTIME_OVERRIDE || undefined,
      shareStrategy: process.env.MF_RUNTIME_OVERRIDE
        ? 'loaded-first'
        : 'version-first',
      shared: process.env.MF_RUNTIME_OVERRIDE
        ? {
            'local-value': {
              import: './app/local-value.js',
              version: '1.0.0',
              requiredVersion: false,
              singleton: true,
            },
          }
        : {
            'manifest-fallback': {
              import: './app/local-value.js',
              shareScope: 'manifest-fallback',
            },
            'manifest-strict': {
              import: './app/local-value.js',
              shareScope: 'manifest-fallback',
              strictVersion: true,
            },
            'manifest-no-fallback': {
              import: false,
              shareScope: 'manifest-fallback',
            },
          },
      remotes: {
        catalog: 'catalog@https://example.invalid/remoteEntry.js',
        unavailable: {
          manifest: 'https://example.invalid/manifest-fallback.json',
          shareScope: 'manifest-fallback',
        },
      },
    },
  },
}

export default nextConfig
