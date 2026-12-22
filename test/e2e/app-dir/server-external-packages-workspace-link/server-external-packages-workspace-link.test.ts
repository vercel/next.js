import {
  nextTestSetup,
  FileRef,
  isNextDeploy,
  isNextDev,
  isNextStart,
} from 'e2e-utils'
import * as path from 'path'

// `my-wasm-pkg` is a pnpm workspace package listed in `serverExternalPackages`.
// It's symlinked into `apps/web/node_modules` and resolves to its real path
// outside of node_modules. It loads CommonJS glue code through a computed path,
// which only works when the package is external.
function setup(
  serverExternalPackagesMonorepo: boolean | undefined,
  {
    esmExternals,
    overrideFiles,
  }: { esmExternals?: boolean; overrideFiles?: Record<string, string> } = {}
) {
  // Options that are `undefined` are omitted.
  const experimental = `experimental: ${JSON.stringify({
    serverExternalPackagesMonorepo,
    esmExternals,
  })},`
  return nextTestSetup({
    files: {
      apps: new FileRef(path.resolve(__dirname, 'apps')),
      packages: new FileRef(path.resolve(__dirname, 'packages')),
      'vercel.json': new FileRef(path.resolve(__dirname, 'vercel.json')),
      'pnpm-workspace.yaml': `packages:
      - 'apps/*'
      - 'packages/*'
      `,
    },
    overrideFiles: {
      ...overrideFiles,
      // A copy of the package.json in the build output. It's written here since
      // Jest doesn't allow multiple package.json files with the same name.
      'packages/my-dist-pkg/build/package.json': JSON.stringify(
        require('./packages/my-dist-pkg/package.json')
      ),
      'apps/web/next.config.js': `
        const path = require('path')

        /** @type {import('next').NextConfig} */
        module.exports = {
          serverExternalPackages: [
            'my-wasm-pkg',
            'my-dual-pkg',
            'my-blocked-pkg',
            '@my-scope/my-scoped-pkg',
            'my-module-pkg',
            'my-aliased-pkg',
            'my-dist-pkg',
            'my-self-pkg',
          ],
          // Applies \`serverExternalPackages\` to the Pages Router too.
          bundlePagesRouterDependencies: true,
          // Aliases must be respected even for external workspace packages.
          turbopack: {
            resolveAlias: {
              'my-blocked-pkg': false,
              'my-blocked-pkg/redirected': './stub.js',
              'my-blocked-pkg/virtual': './stub.js',
            },
          },
          webpack(config) {
            config.resolve.alias = {
              ...config.resolve.alias,
              'my-blocked-pkg$': false,
              'my-blocked-pkg/redirected$': path.join(__dirname, 'stub.js'),
              'my-blocked-pkg/virtual$': path.join(__dirname, 'stub.js'),
            }
            return config
          },
          ${experimental}
        }
      `,
    },
    packageJson: require('./package.json'),
    buildCommand: 'pnpm build',
    startCommand: isNextDev ? 'pnpm dev' : 'pnpm start',
    installCommand: 'pnpm i',
    skipStart: serverExternalPackagesMonorepo !== true,
  })
}

describe('server-external-packages-workspace-link', () => {
  describe('experimental.serverExternalPackagesMonorepo: true', () => {
    const { next, isTurbopack } = setup(true)

    it('should not bundle a workspace package listed in serverExternalPackages', async () => {
      const res = await next.fetch('/api/x')
      expect(res.status).toBe(200)
      const { sum, answer, moduleUrl, wasmPath } = await res.json()
      expect(sum).toBe(3)
      expect(answer).toBe(42)
      // When bundled, `import.meta.url` and `__dirname` are replaced with
      // virtual or build-time paths instead of the runtime location.
      expect(moduleUrl).not.toContain('/ROOT/')
      expect(moduleUrl).toMatch(/packages\/my-wasm-pkg\/node\/index\.js$/)
      expect(wasmPath).not.toMatch(/^\/ROOT\//)
      expect(wasmPath).toMatch(
        /packages[/\\]my-wasm-pkg[/\\]wasm[/\\]my_wasm_bg\.wasm$/
      )
    })

    it('should not bundle a workspace package with separate import and require exports', async () => {
      const res = await next.fetch('/api/x')
      expect(res.status).toBe(200)
      const { format, dualUrl } = await res.json()
      // The route imports the package, so Node.js loads the `import` entry.
      expect(format).toBe('esm')
      expect(dualUrl).not.toContain('/ROOT/')
      expect(dualUrl).toMatch(/packages\/my-dual-pkg\/index\.mjs$/)
    })

    it('should respect aliases of external workspace packages', async () => {
      // Both requests are aliased (to `false` and to another file), so the
      // throwing files of the workspace package must not be loaded.
      const res = await next.fetch('/api/blocked')
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({
        blocked: 'object',
        stub: true,
        virtualStub: true,
      })
      // `my-blocked-pkg/virtual` only exists as an alias, so Node.js can't
      // resolve it. That's not a problem, since it's not external.
      expect(next.cliOutput).not.toContain("can't be external")
    })

    it('should not bundle a subpath of a scoped workspace package', async () => {
      const res = await next.fetch('/api/scoped')
      expect(res.status).toBe(200)
      const { subFile } = await res.json()
      expect(subFile).not.toMatch(/^\/ROOT\//)
      expect(subFile).toMatch(/packages[/\\]my-scoped-pkg[/\\]sub\.js$/)
    })

    it('should load the main field of a workspace package with a module field', async () => {
      // Node.js only uses `main`, so `module` is only loaded when bundled.
      const res = await next.fetch('/api/scoped')
      expect(res.status).toBe(200)
      const { entry } = await res.json()
      expect(entry).toBe('main')
    })

    it('should use the symlink target as the package root', async () => {
      const res = await next.fetch('/api/package-root')
      expect(res.status).toBe(200)
      const { aliasedFile, distFile } = await res.json()
      // The dependency name differs from the `name` in the package.json. webpack
      // bundles it, since it can't be resolved from the app.
      if (isTurbopack) {
        expect(aliasedFile).not.toMatch(/^\/ROOT\//)
        expect(aliasedFile).toMatch(/packages[/\\]my-real-pkg[/\\]index\.js$/)
      }
      // A nested package.json has the same `name` as the package.
      expect(distFile).not.toMatch(/^\/ROOT\//)
      expect(distFile).toMatch(
        /packages[/\\]my-dist-pkg[/\\]build[/\\]main\.js$/
      )
    })

    it('should not externalize a self-reference that resolves outside of the symlink target', async () => {
      const res = await next.fetch('/api/self-reference')
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ value: 'self' })
    })

    it('should not bundle a workspace package in the Pages Router with bundlePagesRouterDependencies', async () => {
      const res = await next.fetch('/api/pages-scoped')
      expect(res.status).toBe(200)
      const { scopedFile } = await res.json()
      expect(scopedFile).not.toMatch(/^\/ROOT\//)
      expect(scopedFile).toMatch(/packages[/\\]my-scoped-pkg[/\\]index\.js$/)
    })

    if (isNextStart) {
      async function readTracedFiles(route: string) {
        const dir = `apps/web/.next/server/${route}`
        const { files } = JSON.parse(await next.readFile(`${dir}.js.nft.json`))
        return (files as string[]).map((file) =>
          path.posix.normalize(path.posix.join(path.posix.dirname(dir), file))
        )
      }

      it('should trace the files of the external workspace package', async () => {
        expect(await readTracedFiles('app/api/x/route')).toEqual(
          expect.arrayContaining([
            'packages/my-wasm-pkg/package.json',
            'packages/my-wasm-pkg/node/index.js',
            'packages/my-wasm-pkg/wasm/my_wasm.cjs',
            'packages/my-wasm-dep/index.js',
            'packages/my-dual-pkg/index.mjs',
            'packages/my-dual-pkg/package.json',
          ])
        )
        expect(await readTracedFiles('app/api/scoped/route')).toEqual(
          expect.arrayContaining([
            'packages/my-scoped-pkg/package.json',
            'packages/my-scoped-pkg/sub.js',
            'packages/my-module-pkg/package.json',
            'packages/my-module-pkg/main.js',
          ])
        )
        expect(await readTracedFiles('app/api/package-root/route')).toEqual(
          expect.arrayContaining([
            ...(isTurbopack
              ? [
                  'packages/my-real-pkg/package.json',
                  'packages/my-real-pkg/index.js',
                ]
              : []),
            'packages/my-dist-pkg/package.json',
            'packages/my-dist-pkg/build/main.js',
          ])
        )
        expect(await readTracedFiles('pages/api/pages-scoped')).toEqual(
          expect.arrayContaining([
            'packages/my-scoped-pkg/package.json',
            'packages/my-scoped-pkg/index.js',
          ])
        )
      })
    }
  })

  describe('experimental.serverExternalPackagesMonorepo: true with esmExternals: false', () => {
    const { next } = setup(true, {
      esmExternals: false,
      overrideFiles: {
        // `my-wasm-pkg` is ESM only, so it can't be loaded with `require()` in
        // all supported Node.js versions.
        'apps/web/app/api/x/route.js': `
          import { format, dualUrl } from 'my-dual-pkg'

          export async function GET() {
            return Response.json({ format, dualUrl })
          }
        `,
      },
    })

    it('should load the require export of an external workspace package', async () => {
      const res = await next.fetch('/api/x')
      expect(res.status).toBe(200)
      const { format, dualUrl } = await res.json()
      expect(format).toBe('cjs')
      expect(dualUrl).not.toContain('/ROOT/')
      expect(dualUrl).toMatch(/packages\/my-dual-pkg\/index\.cjs$/)
    })
  })

  // The build is expected to fail. A deployment with a failing build can't be
  // set up with `skipStart`, so the bundled case runs in dev and start only.
  ;(isNextDeploy ? describe.skip : describe).each([
    { title: 'false', flag: false },
    { title: 'unset (default)', flag: undefined },
  ])('experimental.serverExternalPackagesMonorepo: $title', ({ flag }) => {
    const { next, isTurbopack } = setup(flag)

    // Without the flag, the workspace package is bundled (it doesn't resolve
    // into node_modules), so loading the glue through a computed path fails.
    if (isNextDev) {
      it('should bundle the workspace package and fail at runtime', async () => {
        await next.start()
        const res = await next.fetch('/api/x')
        expect(res.status).toBe(500)
      })
    } else {
      it('should bundle the workspace package and fail the build', async () => {
        const { exitCode, cliOutput } = await next.build()
        expect(exitCode).not.toBe(0)
        expect(cliOutput).toContain('Failed to collect page data for /api/x')
        if (isTurbopack) {
          expect(cliOutput).toContain(
            'Cannot find module as expression is too dynamic'
          )
        } else {
          expect(cliOutput).toContain('ERR_INVALID_ARG_TYPE')
        }
      })
    }
  })
})
