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
      // Use the analyzer's pinned Next.js, not the workspace copy being built
      // in parallel. Alias the target so the client/server guard stays intact.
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
