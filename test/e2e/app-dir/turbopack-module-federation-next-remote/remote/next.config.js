/** @type {import('next').NextConfig} */
const nextConfig = {
  experimental: {
    turbopackModuleFederation: {
      name: 'nextRemote',
      filename: 'nested/nextRemote.js',
      exposes: {
        './message': './lib/message.js',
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
        'producer-share': {
          import: './lib/shared-provider.js',
          version: '1.0.0',
        },
      },
    },
  },
}

module.exports = nextConfig
