import type { NextConfig } from 'next'

const replaceLoader = require.resolve('./replace-loader.js')

const nextConfig: NextConfig = {
  turbopack: {
    rules: {
      // A configured type implemented as a source transform
      '*.raw.js': { type: 'raw' },
      // A loader followed by a configured type
      '*.replaced.txt': { loaders: [replaceLoader], type: 'text' },
      // A loader for files renamed with `turbopackAs`
      '*.replaced.js': { loaders: [replaceLoader] },
    },
  },
}

export default nextConfig
