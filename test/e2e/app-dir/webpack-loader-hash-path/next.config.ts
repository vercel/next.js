import path from 'node:path'
import type { NextConfig } from 'next'

const loader = path.join(__dirname, 'loaders', 'c#dir', 'loader.cjs')

const nextConfig: NextConfig = {
  turbopack: {
    rules: {
      '*.hash-dir': { loaders: [loader], as: '*.js' },
      '*.hash-dir-query': { loaders: [`${loader}?label=a#b`], as: '*.js' },
      '*.hash-pitch': {
        loaders: ['./loaders/pitch.cjs', `${loader}?label=pitched#x`],
        as: '*.js',
      },
    },
  },
}

export default nextConfig
