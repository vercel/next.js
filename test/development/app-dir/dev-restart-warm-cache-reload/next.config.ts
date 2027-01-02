import type { NextConfig } from 'next'

const nextConfig: NextConfig = {
  experimental: {
    // The reload loop this suite guards against needs the persistent dev cache
    // restored across `next dev` restarts. It is the default; set it explicitly
    // so the suite keeps covering it.
    turbopackFileSystemCacheForDev: true,
  },
}

export default nextConfig
