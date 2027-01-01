/**
 * @type {import('next').NextConfig}
 */
const nextConfig = {
  cacheComponents: false,
  experimental: {
    prefetchInlining: true,
  },
}

module.exports = nextConfig
