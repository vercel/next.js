import type { NextConfig } from 'next'

const nextConfig: NextConfig = {
  serverExternalPackages: ['my-esm-wasm-pkg'],
}

export default nextConfig
