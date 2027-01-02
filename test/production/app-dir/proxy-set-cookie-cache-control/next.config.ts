import type { NextConfig } from 'next'

const nextConfig: NextConfig = {
  async headers() {
    return [
      {
        source: '/:path*',
        has: [{ type: 'query', key: 'config-cookie' }],
        headers: [{ key: 'Set-Cookie', value: 'session=user-a' }],
      },
    ]
  },
}

export default nextConfig
