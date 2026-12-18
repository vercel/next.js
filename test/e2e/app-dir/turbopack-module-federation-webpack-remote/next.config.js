const remoteOrigin = process.env.MF_REMOTE_ORIGIN
const factoryPrimary = `factoryPrimary@${remoteOrigin}/factory-primary/remoteEntry.js`
const factoryFallback = `factoryFallback@${remoteOrigin}/factory-fallback/remoteEntry.js`
const factorySameGlobal = `factoryPrimary@${remoteOrigin}/factory-same-global/remoteEntry.js`
function factories(external) {
  return { external, shareScope: 'factories' }
}

/** @type {import('next').NextConfig} */
const nextConfig = {
  turbopack: {
    resolveAlias: { 'alias-share': 'aliased-shared-provider' },
  },
  experimental: {
    turbopackModuleFederation: {
      name: 'nextHost',
      runtimePlugins: [['./runtime-plugin.js', { marker: 'plugin ran' }]],
      remotes: [
        {
          preloadedCatalog: {
            external: `preloadedCatalog@${process.env.MF_REMOTE_ORIGIN}/no-container.js`,
            shareScope: 'preloaded',
          },
        },
        {
          catalog: `catalog@${process.env.MF_REMOTE_ORIGIN}/browser/remoteEntry.js`,
          ...(process.env.MF_REMOTE_MANIFEST
            ? {
                catalogManifest: `${process.env.MF_REMOTE_MANIFEST}?v=1#hash`,
                catalogObject: {
                  manifest: `${process.env.MF_REMOTE_MANIFEST}?v=2`,
                  shareScope: 'default',
                },
              }
            : {}),
          fallbackCatalog: [
            `missingCatalog@${process.env.MF_REMOTE_ORIGIN}/missing/remoteEntry.js`,
            `catalog@${process.env.MF_REMOTE_ORIGIN}/browser/remoteEntry.js`,
          ],
          workerCatalog: {
            external: `workerCatalog@${process.env.MF_REMOTE_ORIGIN}/worker/remoteEntry.js`,
            shareScope: 'worker',
          },
          preloadedCatalog: {
            external: `catalog@${process.env.MF_REMOTE_ORIGIN}/browser/remoteEntry.js`,
            shareScope: 'preloaded',
          },
          factoryCatalog: factories([factoryPrimary, factoryFallback]),
          sameGlobalAvailable: factories([
            `factoryFallback@${remoteOrigin}/missing-factory/remoteEntry.js`,
            factoryFallback,
          ]),
          sameGlobalGuarded: factories([factoryPrimary, factorySameGlobal]),
          sameGlobalContinues: factories([
            factoryPrimary,
            factorySameGlobal,
            factoryFallback,
          ]),
          __turbopack_remote_4_1: factories(factoryPrimary),
          missingCatalog: {
            external: `missingCatalog@${process.env.MF_REMOTE_ORIGIN}/no-container.js`,
            shareScope: 'preloaded-missing',
          },
        },
      ],
      shared: {
        react: { singleton: true, eager: true, requiredVersion: false },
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
