import type { NextConfig } from 'next'

const nextConfig: NextConfig = {
  // Only the validation fixture needs Cache Components.
  ...(process.env.TEST_VALIDATE_ROOT === '1' && {
    cacheComponents: true,
    partialPrefetching: true,
  }),
  experimental: {
    requestInsights: true,
  },
}

export default nextConfig
