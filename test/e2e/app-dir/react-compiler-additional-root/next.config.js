const fs = require('node:fs')
const path = require('node:path')

// `prepare-additional-root.mjs` links `babel-plugin-react-compiler` into
// `node_modules` from a directory outside of the project, which is registered
// as an additional root here.
const pluginRoot = path.dirname(
  fs.realpathSync(
    path.join(__dirname, 'node_modules/babel-plugin-react-compiler')
  )
)

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactCompiler: { compilationMode: 'all' },
  experimental: {
    turbopackAdditionalRoots: {
      reactCompilerPlugin: {
        path: pluginRoot,
      },
    },
  },
}

module.exports = nextConfig
