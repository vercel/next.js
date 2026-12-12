import type { NextConfig } from 'next'

// `experimental.turbopackRustReactCompiler` is only supported with Turbopack.
// The test replaces this config with a webpack-only one when it runs with
// webpack.
const nextConfig: NextConfig = {
  reactCompiler: true,
  experimental: {
    requestInsights: true,
    turbopackRustReactCompiler: true,
  },
}

export default nextConfig
