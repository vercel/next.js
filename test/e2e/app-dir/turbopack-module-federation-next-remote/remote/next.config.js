const { PHASE_DEVELOPMENT_SERVER } = require('next/constants')

/** @type {import('next').NextConfig} */
const nextConfig = {
  experimental: {
    turbopackModuleFederation: {
      name: 'nextRemote',
      filename: 'nested/nextRemote.js',
      exposes: {
        './message': './lib/message.js',
        './styled': './lib/styled.tsx',
      },
      shared: {
        'producer-class-eager': {
          import: './lib/class-provider.cjs',
          version: '1.0.0',
          eager: true,
        },
        'producer-class-lazy': {
          import: './lib/class-provider.cjs',
          version: '1.0.0',
        },
        'producer-async-eager': {
          import: './lib/async-provider.js',
          version: '1.0.0',
          eager: true,
        },
        'producer-async-lazy': {
          import: './lib/async-provider.js',
          version: '1.0.0',
        },
        'other-scope': {
          import: './lib/class-provider.cjs',
          shareKey: 'producer-share',
          shareScope: 'other',
          version: '1.0.0',
        },
        'producer-share': {
          import: './lib/shared-provider.js',
          version: '1.0.0',
        },
        'inferred-provider': {
          import: 'federation-producer-fixture',
        },
        'explicit-provider': {
          import: 'federation-producer-fixture',
          version: '2.0.0',
        },
        'unversioned-provider': {
          import: './lib/shared-provider.js',
        },
      },
    },
  },
}

module.exports = (phase) =>
  phase === PHASE_DEVELOPMENT_SERVER
    ? nextConfig
    : { ...nextConfig, output: 'standalone' }
