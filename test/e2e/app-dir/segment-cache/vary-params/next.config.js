// vary-params-inlining.test.ts turns on prefetch inlining and Partial
// Prefetching for the same app.
const inlining = process.env.VARY_PARAMS_PREFETCH_INLINING === '1'

/**
 * @type {import('next').NextConfig}
 */
const nextConfig = {
  cacheComponents: true,
  partialPrefetching: inlining,
  experimental: {
    ledgers: process.env.__NEXT_TEST_AXIS !== 'A',
    optimisticRouting: true,
    prefetchInlining: inlining,
    varyParams: true,
  },
}

module.exports = nextConfig
