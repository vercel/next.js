import type { NextConfig } from 'next'

const nextConfig: NextConfig = {
  reactCompiler: true,
  // Strict Mode renders components twice in development, and the test counts
  // renders.
  reactStrictMode: false,
  turbopack: {
    // The virtual store is a sibling of the project. Set the root explicitly, so
    // that an inferred root can't cover both.
    root: __dirname,
  },
  experimental: {
    turbopackDetectGlobalVirtualStore: true,
  },
}

export default nextConfig
