/**
 * @type {import('next').NextConfig}
 */
const nextConfig = {
  cacheComponents: true,
  cacheHandlers: {
    remote: require.resolve('./file-cache-handler.js'),
  },
}

module.exports = nextConfig
