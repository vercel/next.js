/** @type {import('next').NextConfig} */
module.exports = {
  cacheComponents: true,
  experimental: process.env.NEXT_TEST_ROUTE_GRAPH
    ? { nextCheckRouteGraph: process.env.NEXT_TEST_ROUTE_GRAPH === '1' }
    : {},
  async rewrites() {
    return [{ source: '/rewritten', destination: '/throws' }]
  },
  async redirects() {
    return [{ source: '/moved', destination: '/streaming', permanent: false }]
  },
}
