import { loadEnvConfig } from '@next/env'
import { resolve, join } from 'path'
import { PHASE_TEST } from '../../shared/lib/constants'
import * as Log from '../output/log'
import { findPagesDir } from '../../lib/find-pages-dir'
import { lockfilePatchPromise } from '../swc'
import { installBindings } from '../swc/install-bindings'
import type { JestTransformerConfig } from '../swc/jest-transformer'
import type { Config } from '@jest/types'

import {
  createJestResolverConfig,
  setJestResolverConfig,
} from './jest-resolver-config'

const DEFAULT_TRANSPILED_PACKAGES: string[] = require('../../lib/default-transpiled-packages.json')

function getConfig(dir: string) {
  const { default: loadConfig } =
    require('../../server/config') as typeof import('../../server/config')
  return loadConfig(PHASE_TEST, dir)
}

/**
 * Loads closest package.json in the directory hierarchy
 */
function loadClosestPackageJson(dir: string, attempts = 1): any {
  if (attempts > 5) {
    throw new Error("Can't resolve main package.json file")
  }
  var mainPath = attempts === 1 ? './' : Array(attempts).join('../')
  try {
    return require(join(dir, mainPath + 'package.json'))
  } catch (e) {
    return loadClosestPackageJson(dir, attempts + 1)
  }
}

/** Loads dotenv files and sets environment variables based on next config. */
function setUpEnv(dir: string) {
  const dev = false
  loadEnvConfig(dir, dev, Log)
}

/**
 * @example
 * ```ts
 * // Usage in jest.config.js
 * const nextJest = require('next/jest');
 *
 * // Optionally provide path to Next.js app which will enable loading next.config.js and .env files
 * const createJestConfig = nextJest({ dir })
 *
 * // Any custom config you want to pass to Jest
 * const customJestConfig = {
 *     setupFilesAfterEnv: ['<rootDir>/jest.setup.js'],
 * }
 *
 * // createJestConfig is exported in this way to ensure that next/jest can load the Next.js config which is async
 * module.exports = createJestConfig(customJestConfig)
 * ```
 *
 * Read more: [Next.js Docs: Setting up Jest with Next.js](https://nextjs.org/docs/app/building-your-application/testing/jest)
 */
export default function nextJest(options: { dir?: string } = {}) {
  // createJestConfig
  return (
    customJestConfig?:
      | Config.InitialProjectOptions
      | (() => Promise<Config.InitialProjectOptions>)
  ) => {
    // Function that is provided as the module.exports of jest.config.js
    // Will be called and awaited by Jest
    return async (): Promise<Config.InitialProjectOptions> => {
      let nextConfig
      let jsConfig
      let resolvedBaseUrl
      let isEsmProject = false
      let pagesDir: string | undefined
      let serverComponents: boolean | undefined
      const configDir = options.dir ? resolve(options.dir) : undefined

      if (configDir) {
        const packageConfig = loadClosestPackageJson(configDir)
        isEsmProject = packageConfig.type === 'module'

        nextConfig = await getConfig(configDir)
        const findPagesDirResult = findPagesDir(configDir)
        serverComponents = !!findPagesDirResult.appDir
        pagesDir = findPagesDirResult.pagesDir
        setUpEnv(configDir)
        // TODO: revisit when bug in SWC is fixed that strips `.css`
        const { default: loadJsConfig } =
          require('../load-jsconfig') as typeof import('../load-jsconfig')
        const result = await loadJsConfig(configDir, nextConfig)
        jsConfig = result.jsConfig
        resolvedBaseUrl = result.resolvedBaseUrl
      }
      // Ensure provided async config is supported
      const resolvedJestConfig =
        (typeof customJestConfig === 'function'
          ? await customJestConfig()
          : customJestConfig) ?? {}

      // eagerly load swc bindings instead of waiting for transform calls
      await installBindings(nextConfig?.experimental?.useWasmBinary)

      if (lockfilePatchPromise.cur) {
        await lockfilePatchPromise.cur
      }

      const imageConfig = nextConfig?.images
        ? {
            deviceSizes: nextConfig.images.deviceSizes,
            imageSizes: nextConfig.images.imageSizes,
            qualities: nextConfig.images.qualities,
            path: nextConfig.images.path,
            loader: nextConfig.images.loader,
            dangerouslyAllowSVG: nextConfig.images.dangerouslyAllowSVG,
            unoptimized: nextConfig.images.unoptimized,
          }
        : undefined

      const transpiled = (nextConfig?.transpilePackages ?? [])
        .concat(DEFAULT_TRANSPILED_PACKAGES)
        .concat(
          imageConfig
            ? [
                // Dist paths for normal package resolution.
                'next/dist/client',
                'next/dist/shared/lib',
                // Source paths can appear under pnpm file: installs.
                'next/src/client',
                'next/src/shared/lib',
              ]
            : []
        )
        .join('|')
      const transpiledPathRegex = transpiled.replace(/\//g, '[\\\\/]')

      const jestTransformerConfig: JestTransformerConfig = {
        modularizeImports: nextConfig?.modularizeImports,
        swcPlugins: nextConfig?.experimental?.swcPlugins,
        compilerOptions: nextConfig?.compiler,
        jsConfig,
        resolvedBaseUrl,
        serverComponents,
        isEsmProject,
        pagesDir,
        imageConfig,
        configDir: options.dir,
      }

      const resolverConfig = createJestResolverConfig({
        baseUrl: resolvedBaseUrl?.baseUrl,
        isImplicit: resolvedBaseUrl?.isImplicit ?? !resolvedBaseUrl?.baseUrl,
        paths: jsConfig?.compilerOptions?.paths,
        resolver: resolvedJestConfig.resolver,
      })

      if (configDir) {
        setJestResolverConfig(configDir, resolverConfig)
      }

      const moduleNameMapper: Record<string, string | string[]> = {
        // Handle CSS imports (with CSS modules)
        // https://jestjs.io/docs/webpack#mocking-css-modules
        '^.+\\.module\\.(css|sass|scss)$': require.resolve('./object-proxy.js'),

        // Handle CSS imports (without CSS modules)
        '^.+\\.(css|sass|scss)$': require.resolve('./__mocks__/styleMock.js'),

        // Handle image imports
        '^.+\\.(png|jpg|jpeg|gif|webp|avif|ico|bmp)$': require.resolve(
          `./__mocks__/fileMock.js`
        ),

        // Keep .svg to it's own rule to make overriding easy
        '^.+\\.(svg)$': require.resolve(`./__mocks__/fileMock.js`),

        // Handle @next/font
        '@next/font/(.*)': require.resolve('./__mocks__/nextFontMock.js'),
        // Handle next/font
        'next/font/(.*)': require.resolve('./__mocks__/nextFontMock.js'),
        // Disable server-only
        '^server-only$': require.resolve('./__mocks__/empty.js'),

        // custom config comes last to ensure the above rules are matched,
        // fixes the case where @pages/(.*) -> src/pages/$! doesn't break
        // CSS/image mocks
        ...(resolvedJestConfig.moduleNameMapper || {}),
      }

      const resolver = resolverConfig.baseUrl
        ? require.resolve('./resolver')
        : resolvedJestConfig.resolver

      return {
        ...resolvedJestConfig,
        moduleNameMapper,
        ...(resolver ? { resolver } : {}),
        testPathIgnorePatterns: [
          // Don't look for tests in node_modules
          '/node_modules/',
          // Don't look for tests in the Next.js build output
          '/.next/',
          // Custom config can append to testPathIgnorePatterns but not modify it
          // This is to ensure `.next` and `node_modules` are always excluded
          ...(resolvedJestConfig.testPathIgnorePatterns || []),
        ],

        transform: {
          // Use SWC to compile tests
          '^.+\\.(js|jsx|ts|tsx|mjs)$': [
            require.resolve('../swc/jest-transformer'),
            jestTransformerConfig,
          ],
          // Allow for appending/overriding the default transforms
          ...(resolvedJestConfig.transform || {}),
        },

        transformIgnorePatterns: [
          // To match Next.js behavior node_modules is not transformed, only `transpiledPackages`
          ...(transpiled
            ? [
                `/node_modules/(?!.pnpm)(?!(${transpiled})/)`,
                // For pnpm: standard packages use "next@version", but file: refs
                // use "file+..+next-repo-...". Don't ignore when the path leads
                // to a transpiled package (e.g. .../node_modules/next/).
                `/node_modules[\\\\/]\\.pnpm[\\\\/](?!(${transpiled.replace(
                  /\//g,
                  '\\+'
                )})@)(?!.*node_modules[\\\\/](${transpiledPathRegex})[\\\\/])`,
              ]
            : ['/node_modules/']),
          // CSS modules are mocked so they don't need to be transformed
          '^.+\\.module\\.(css|sass|scss)$',

          // Custom config can append to transformIgnorePatterns but not modify it
          // This is to ensure `node_modules` and .module.css/sass/scss are always excluded
          ...(resolvedJestConfig.transformIgnorePatterns || []),
        ],
        watchPathIgnorePatterns: [
          // Don't re-run tests when the Next.js build output changes
          '/.next/',
          ...(resolvedJestConfig.watchPathIgnorePatterns || []),
        ],
      }
    }
  }
}
