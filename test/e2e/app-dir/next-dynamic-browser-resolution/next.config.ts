import path from 'node:path'
import type { NextConfig } from 'next'

const nextConfig: NextConfig = {
  turbopack: {
    resolveAlias: {
      'dual-alias': {
        browser: './lib/alias-browser.js',
        default: './lib/alias-default.js',
      },
    },
  },
  webpack(config, { isServer }) {
    config.resolve.alias['dual-alias'] = path.join(
      __dirname,
      isServer ? 'lib/alias-default.js' : 'lib/alias-browser.js'
    )
    return config
  },
}

export default nextConfig
