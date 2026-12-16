const developmentRewrites = () => {
  return [
    {
      source: '/data/:path*',
      destination: 'http://localhost:4000/data/:path*',
    },
    {
      source: '/history/:path*',
      destination: 'http://localhost:4000/history/:path*',
    },
  ]
}

/** @type {import('next').NextConfig} */
const nextConfig = {
  output: 'export',
  distDir: 'dist',
  reactCompiler: true,
  turbopack: {
    resolveAlias: {
      // The pinned Next.js predates the resolver fix for RSC boundary aliases.
      // Remove this once the pin includes the fix.
      'next/dist/compiled/client-only/index':
        './node_modules/next/dist/compiled/client-only/index.js',
    },
  },
  experimental: {
    turbopackRustReactCompiler: true,
  },
  rewrites:
    process.env.NODE_ENV === 'development' ? developmentRewrites : undefined,
}

export default nextConfig
