import type { NextConfig } from 'next'

const nextConfig: NextConfig = {
  cacheComponents: true,
  cacheHandlers: {
    'prerender-marker': require.resolve('./prerender-marker-handler.js'),
  },
}

export default nextConfig
