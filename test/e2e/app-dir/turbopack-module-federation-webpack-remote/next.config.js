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
          workerCatalog: {
            external: `workerCatalog@${process.env.MF_REMOTE_ORIGIN}/worker/remoteEntry.js`,
            shareScope: 'worker',
          },
          preloadedCatalog: `catalog@${process.env.MF_REMOTE_ORIGIN}/browser/remoteEntry.js`,
          missingCatalog: 'missingCatalog@/no-container.js',
        },
      ],
      shared: {
        'alias-share': 'alias-share',
        'shared-value': 'shared-value',
        'unversioned-value': {
          import: 'shared-value',
          version: false,
          requiredVersion: false,
        },
        'pinned-value': {
          import: 'shared-value',
          version: '7.0.0',
        },
        'named-provider': {
          import: 'alias-share',
          packageName: 'shared-value',
        },
        'local-provider': { import: './local-fallback.js' },
        'remote-shared': {
          import: './remote-shared-fallback.js',
          version: '1.5.0',
          requiredVersion: '^2.0.0',
          singleton: true,
          strictVersion: true,
        },
        'strict-remote-shared': {
          import: false,
          shareKey: 'remote-shared',
          requiredVersion: '^3.0.0',
          singleton: true,
          strictVersion: true,
        },
        'local-fallback': {
          import: './local-fallback.js',
          version: '1.0.0',
          requiredVersion: '^1.0.0',
        },
        'default-shared': {},
      },
    },
  },
}

module.exports = nextConfig
