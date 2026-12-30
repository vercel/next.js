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
          workerCatalog: {
            external: `workerCatalog@${process.env.MF_REMOTE_ORIGIN}/worker/remoteEntry.mjs`,
            shareScope: 'worker',
          },
          preloadedCatalog: `catalog@${process.env.MF_REMOTE_ORIGIN}/browser/remoteEntry`,
          stalledCatalog: [
            'stalledCatalog@/stalled-catalog',
            `catalog@${process.env.MF_REMOTE_ORIGIN}/browser/remoteEntry`,
          ],
          missingCatalog: 'missingCatalog@/no-container.js',
        },
      ],
      shared: {
        // Offer the host's React without turning its normal imports into consumers.
        'host-react': { import: 'react', shareKey: 'react' },
        'federation-shared-class': {},
        'federation-shared-marked': {},
        'federation-shared-esm': {},
        'shared-class-consumer': {
          import: false,
          shareKey: 'federation-shared-class',
          requiredVersion: '1.0.0',
          strictVersion: true,
        },
        'shared-object-consumer': {
          import: false,
          shareKey: 'shared-value',
          requiredVersion: '1.2.0',
          strictVersion: true,
        },
        'alias-share': 'alias-share',
        'shared-value': '^1.0.0',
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
        'relative-share': { import: './shared-value.js', version: '1.0.0' },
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
        'range-v1': {
          import: './range-v1.js',
          shareKey: 'range-lib',
          version: '1.5.0',
          requiredVersion: '^1.0.0',
        },
        'range-v2': {
          import: './range-v2.js',
          shareKey: 'range-lib',
          version: '2.3.0',
          requiredVersion: '^2.0.0',
        },
        'range-union': {
          import: false,
          shareKey: 'range-lib',
          requiredVersion: '<2 || >=3',
        },
        'range-hyphen': {
          import: false,
          shareKey: 'range-lib',
          requiredVersion: '2.0.0 - 2.5.0',
        },
        'prefix/': {
          import: './prefix/',
          shareKey: 'prefix/',
          version: '1.0.0',
        },
        'eager-local': {
          import: './eager-local.js',
          version: '1.0.0',
          requiredVersion: '^1.0.0',
          eager: true,
        },
      },
    },
  },
}

module.exports = nextConfig
