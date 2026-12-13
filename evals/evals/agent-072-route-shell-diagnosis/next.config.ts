import type { NextConfig } from 'next'

const config: NextConfig = {
  // The runner adds the documentation pointer only in the bundled-docs arm.
  agentRules: false,
  experimental: { nextCheckRouteGraph: true },
}

export default config
