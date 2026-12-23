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
        'producer-share': {
          import: './lib/shared-provider.js',
          version: '1.0.0',
        },
      },
    },
  },
}

module.exports = nextConfig
