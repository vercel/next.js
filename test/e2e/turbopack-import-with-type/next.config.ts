import type { NextConfig } from 'next'

const config: NextConfig = {
  experimental: {
    turbopackImportTypeBytes: true,
  },
  turbopack: {
    rules: {
      // Importing some.js as bytes or text must not restart rule matching.
      '**/some.js': {
        loaders: ['./unexpected-loader.cjs'],
      },
      // This rule configures a .txt file as ecmascript to test that
      // import attributes (with { type: 'bytes' }) take priority
      '**/configured-as-ecmascript.txt': {
        type: 'ecmascript',
      },
    },
  },
}

export default config
