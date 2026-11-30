import type { NextConfig } from 'next'

const cacheComponents = process.env.GO_STATIC_CACHE_COMPONENTS === '1'

const nextConfig: NextConfig = {
  compress: false,
  output:
    process.env.GO_STATIC_OUTPUT === 'export'
      ? 'export'
      : process.env.GO_STATIC_OUTPUT === 'standalone'
        ? 'standalone'
        : undefined,
  adapterPath: process.env.GO_STATIC_ADAPTER
    ? require.resolve('./capture-adapter.mjs')
    : undefined,
  cacheComponents,
  partialPrefetching: cacheComponents,
  experimental: {
    goRoutes: true,
    // The CI matrix can enable this independently of its prerequisite.
    cachedNavigations: cacheComponents,
  },
}

export default nextConfig
