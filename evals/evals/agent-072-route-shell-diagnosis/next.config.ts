import type { NextConfig } from 'next'

const config: NextConfig = {
  experimental: { nextCheckRouteGraph: true },
}

export default config
