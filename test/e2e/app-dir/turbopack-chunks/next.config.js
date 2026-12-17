/**
 * @type {import('next').NextConfig}
 */
const nextConfig = {
  experimental: {
    turbopackMinify: false,
    turbopackModuleIds: 'named',
    turbopackScopeHoisting: false,
  },
}

module.exports = nextConfig
