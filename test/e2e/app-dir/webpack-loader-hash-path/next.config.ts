import path from 'node:path'
import type { NextConfig } from 'next'

const loader = path.join(__dirname, 'loaders', 'c#dir', 'loader.cjs')
const esmLoader = path.join(__dirname, 'loaders', 'esm-loader.mjs')

const nextConfig: NextConfig = {
  turbopack: {
    rules: {
      '*.hash-dir': { loaders: [loader], as: '*.js' },
      '*.hash-dir-query': { loaders: [`${loader}?label=a#b`], as: '*.js' },
      '*.esm-loader': { loaders: [esmLoader], as: '*.js' },
    },
  },
}

export default nextConfig
