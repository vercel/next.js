import path from 'path'
import type { NextConfig } from 'next'

const nextConfig: NextConfig = {
  adapterPath: path.join(__dirname, 'my-adapter.mjs'),
}

export default nextConfig
