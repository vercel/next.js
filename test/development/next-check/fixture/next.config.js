/** @type {import('next').NextConfig} */
module.exports = {
  cacheComponents: true,
  async rewrites() {
    return [{ source: '/rewritten', destination: '/throws' }]
  },
  async redirects() {
    return [{ source: '/moved', destination: '/streaming', permanent: false }]
  },
}
