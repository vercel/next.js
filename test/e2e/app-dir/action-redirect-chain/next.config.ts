import type { NextConfig } from 'next'

const nextConfig: NextConfig = {
  basePath: '/base',
  async redirects() {
    return [
      {
        source: '/form/start',
        destination: '/dashboard?tag=relative',
        permanent: false,
      },
      {
        source: '/form/root',
        destination: '/?tag=home',
        permanent: false,
      },
      { source: '/start', destination: '/entry', permanent: true },
      {
        source: '/entry',
        destination: '/dashboard?tag=entry',
        permanent: false,
      },
      { source: '/old', destination: '/vanished', permanent: false },
      { source: '/missing', destination: '/never-existed', permanent: false },
      { source: '/jump', destination: '/alias', permanent: false },
    ]
  },
  async rewrites() {
    return [{ source: '/alias', destination: '/dashboard?tag=rewrite' }]
  },
}

export default nextConfig
