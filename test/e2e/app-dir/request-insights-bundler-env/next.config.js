// cssChunking: "graph" is Turbopack-only. loadConfig throws when TURBOPACK is
// not set, letting the test assert that the CLI selects the right bundler.
/** @type {import('next').NextConfig} */
const nextConfig = {
  experimental: {
    requestInsights: true,
    cssChunking: 'graph',
  },
}

module.exports = nextConfig
