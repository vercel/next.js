/**
 * @type {import('next').NextConfig}
 */
const nextConfig = {
  assetPrefix: '/chunks-assets',
  experimental: {
    turbopackMinify: false,
    turbopackModuleIds: 'named',
    turbopackScopeHoisting: false,
  },
}

module.exports = nextConfig
