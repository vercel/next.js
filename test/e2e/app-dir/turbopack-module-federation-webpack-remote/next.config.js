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
          catalog: `catalog@${process.env.MF_REMOTE_ORIGIN}/browser/remoteEntry`,
          workerCatalog: `workerCatalog@${process.env.MF_REMOTE_ORIGIN}/worker/remoteEntry.mjs`,
          preloadedCatalog: `catalog@${process.env.MF_REMOTE_ORIGIN}/browser/remoteEntry`,
          stalledCatalog: [
            'stalledCatalog@/stalled-catalog',
            `catalog@${process.env.MF_REMOTE_ORIGIN}/browser/remoteEntry`,
          ],
          missingCatalog: 'missingCatalog@/no-container.js',
        },
      ],
      shared: [
        'react',
        { 'shared-value': '^1.0.0' },
        'alias-share',
        'federation-shared-class',
        'federation-shared-marked',
        'federation-shared-esm',
        { 'relative-share': { import: './shared-value.js', version: '1.0.0' } },
      ],
    },
  },
}

module.exports = nextConfig
