/**
 * @type {import('next').NextConfig}
 */
const nextConfig = {
  turbopack: { debugIds: true },
  experimental: {
    cpus: 1,
    serverSourceMaps: true,
    instantInsights: {
      validationLevel: 'manual-warning',
    },
  },
}

module.exports = nextConfig
