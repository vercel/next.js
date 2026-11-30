import type { NextConfig } from 'next'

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
  cacheComponents: process.env.GO_STATIC_CACHE_COMPONENTS === '1',
  partialPrefetching: process.env.GO_STATIC_CACHE_COMPONENTS === '1',
  experimental: { goRoutes: true },
}

export default nextConfig
