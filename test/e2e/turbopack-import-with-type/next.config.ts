import type { NextConfig } from 'next'

const config: NextConfig = {
  experimental: {
    turbopackImportTypeBytes: true,
  },
  turbopack: {
    rules: {
      // Generated modules must not run loaders that match their new extension.
      '*.{js,mjs,cjs}': {
        condition: { path: /\.\[(bytes|text|json)\]\.[cm]?js$/ },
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
