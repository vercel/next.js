/** @type {import('next').NextConfig} */
const nextConfig = {
  turbopack: {
    resolveAlias: { 'alias-share': 'aliased-shared-provider' },
  },
  experimental: {
    turbopackModuleFederation: {
      name: 'nextHost',
      remotes: [
        'preloadedCatalog@/no-container.js',
        {
          catalog: `catalog@${process.env.MF_REMOTE_ORIGIN}/browser/remoteEntry.js`,
          workerCatalog: `workerCatalog@${process.env.MF_REMOTE_ORIGIN}/worker/remoteEntry.js`,
          preloadedCatalog: `catalog@${process.env.MF_REMOTE_ORIGIN}/browser/remoteEntry.js`,
          missingCatalog: 'missingCatalog@/no-container.js',
        },
      ],
      shared: ['shared-value', 'alias-share'],
    },
  },
}

module.exports = nextConfig
