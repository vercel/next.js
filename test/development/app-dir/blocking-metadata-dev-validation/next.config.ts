import type { NextConfig } from 'next'

const nextConfig: NextConfig = {
  cacheComponents: true,
  htmlLimitedBots: /BlockingMetadataBot/,
}

export default nextConfig
