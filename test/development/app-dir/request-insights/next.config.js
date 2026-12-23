/**
 * @type {import('next').NextConfig}
 */
const nextConfig = {
  distDir: 'build',
  cacheComponents: true,
  async rewrites() {
    return [{ source: '/catalog/:slug', destination: '/legacy/:slug' }]
  },
  experimental: {
    instantInsights: {
      validationLevel: 'manual-warning',
    },
  },
}

module.exports = nextConfig
