import {
  writeTable,
  tableVersion,
} from 'next/dist/server/switchyard/contracts/table.generated'
import fs from 'fs'
import os from 'os'
import path from 'path'
import {
  buildSwitchyardRouteTable,
  collectSwitchyardRouteTable,
  patternOf,
  type SwitchyardConfig,
  type SwitchyardBuildOutput,
  type SwitchyardRouteTableInput,
} from 'next/dist/server/switchyard/router/table'
import {
  buildProductionStaticAssetIndex,
  type StaticAssetMeta,
} from 'next/dist/server/serve-static'
import { RouteKind } from 'next/dist/server/route-kind'

// The route table Node sends Switchyard: page paths
// become the segment lists Switchyard matches, and an app gets no direct
// routes when a rule Node runs before routing could apply.
describe('switchyard-route-table', () => {
  describe('patternOf', () => {
    it.each([
      ['/', []],
      ['/api/users', ['api', 'users']],
      ['/api/users/[id]', ['api', 'users', { param: 'id' }]],
      ['/docs/[...path]', ['docs', { rest: 'path', min: 1 }]],
      ['/docs/[[...path]]', ['docs', { rest: 'path', min: 0 }]],
      ['/[lang]/[...path]', [{ param: 'lang' }, { rest: 'path', min: 1 }]],
      ['/[[...slug]]', [{ rest: 'slug', min: 0 }]],
    ])('reads %s', (page, pattern) => {
      expect(patternOf(page)).toEqual(pattern)
    })

    it.each([
      // A catch-all can only end a pattern.
      '/docs/[...path]/edit',
      '/docs/[[...path]]/edit',
      // Interception routes.
      '/feed/(.)[id]',
      '/feed/(..)photo/[id]',
      '/feed/(.)[[...rest]]',
      // Brackets that aren't a whole-segment parameter.
      '/a[b]',
      '/[id]x',
      // The router reads parameter a, then the literal "[b]".
      '/x/[a][b]',
      // The router reads "[]" as a literal, not a parameter.
      '/[]/[id]',
    ])('refuses %s', (page) => {
      expect(patternOf(page)).toBeUndefined()
    })
  })

  describe('buildSwitchyardRouteTable', () => {
    // The two rules a deploymentId adds (load-custom-routes.ts).
    const deploymentRules = [
      { source: '/:path*', has: [{ type: 'header', key: 'RSC' }] },
      { source: '/_next/data/(.*)' },
    ]
    const goPages: Record<string, string> = {
      '/api/health': '/api/health/route',
      '/api/users/[id]': '/api/users/[id]/route',
    }
    const input = (
      overrides: Partial<SwitchyardRouteTableInput> = {}
    ): SwitchyardRouteTableInput => ({
      goRoutes: true,
      basePath: '',
      hasI18n: false,
      trailingSlash: false,
      compress: true,
      useFileSystemPublicRoutes: true,
      hasMiddleware: false,
      hasInstrumentation: false,
      keepsInternalHeaders: false,
      headers: [],
      onMatchHeaders: [],
      redirects: [{ internal: true }],
      beforeFilesRewrites: [],
      afterFilesRewrites: [],
      files: [],
      publicFiles: ['/favicon.ico'],
      appFiles: ['/', '/api/health', '/api/users/new'],
      pageFiles: ['/legacy'],
      dynamicRoutes: [
        { page: '/_next/data/[...path]', dataRouteRegex: '^/_next/data' },
        { page: '/api/users/[id]' },
        { page: '/blog/[slug]' },
      ],
      appRoute: (pathname) =>
        goPages[pathname]
          ? { kind: RouteKind.APP_ROUTE_GO, page: goPages[pathname] }
          : { kind: RouteKind.APP_PAGE, page: `${pathname}/page` },
      internalHeaders: ['x-matched-path'],
      maxHeaderBytes: 16384,
      ...overrides,
    })

    it('stamps the same revision on enabled and disabled tables', () => {
      expect(tableVersion).toMatch(/^[a-f0-9]{64}$/)
      for (const goRoutes of [true, false]) {
        const table = buildSwitchyardRouteTable(input({ goRoutes }))
        expect(table).not.toHaveProperty('contract')
        expect(writeTable(table)).toEqual({
          ...table,
          contract: { version: tableVersion },
        })
      }
    })

    it('passes the basePath to Switchyard', () => {
      expect(
        buildSwitchyardRouteTable(input({ basePath: '/docs' }))
      ).toMatchObject({
        basePath: '/docs',
        goExact: { '/api/health': '/api/health/route' },
      })
    })

    it("splits Node's routes into Node's and route.go's, in Node's order", () => {
      const table = buildSwitchyardRouteTable(input())
      expect(table).toMatchObject({
        nodeExact: ['/', '/api/users/new', '/favicon.ico', '/legacy'],
        goExact: { '/api/health': '/api/health/route' },
        dynamic: [
          {
            path: ['api', 'users', { param: 'id' }],
            go: '/api/users/[id]/route',
          },
          { path: ['blog', { param: 'slug' }] },
        ],
      })
    })

    it.each<[string, Partial<SwitchyardRouteTableInput>]>([
      ['experimental.goRoutes is off', { goRoutes: false }],
      ['proxy', { hasMiddleware: true }],
      ['instrumentation', { hasInstrumentation: true }],
      ['i18n', { hasI18n: true }],
      ['headers', { headers: [{}] }],
      ['rewrites', { beforeFilesRewrites: [{}] }],
      ['rewrites', { afterFilesRewrites: [{}] }],
      ['trailingSlash', { trailingSlash: true }],
      ['redirects', { redirects: [{ internal: true }, {}] }],
      ['useFileSystemPublicRoutes', { useFileSystemPublicRoutes: false }],
      ['NEXT_PRIVATE_TEST_HEADERS', { keepsInternalHeaders: true }],
      [
        'unsupported route pattern /feed/(.)[id]',
        { dynamicRoutes: [{ page: '/feed/(.)[id]' }] },
      ],
      ['no route.go routes', { appRoute: () => undefined }],
      ['unsupported basePath /a//b', { basePath: '/a//b' }],
      ['unsupported basePath /a/./b', { basePath: '/a/./b' }],
      ['unsupported basePath /a/../b', { basePath: '/a/../b' }],
      ['unsupported basePath /a%2Fb', { basePath: '/a%2Fb' }],
      ['unsupported basePath /docs/é', { basePath: '/docs/é' }],
      // Node adds a deploymentId's header under these through its
      // /_next/data/(.*) rule, which doesn't carry the basePath.
      [
        'unsupported basePath /_next/data/shop',
        { basePath: '/_next/data/shop', onMatchHeaders: deploymentRules },
      ],
      [
        'unsupported basePath /_NEXT',
        { basePath: '/_NEXT', onMatchHeaders: deploymentRules },
      ],
    ])('gives no direct routes because of %s', (reason, overrides) => {
      expect(buildSwitchyardRouteTable(input(overrides))).toEqual({
        reason,
      })
    })

    it('sends requests with a header a header rule reads to Node', () => {
      const table = buildSwitchyardRouteTable(
        input({ onMatchHeaders: deploymentRules })
      )
      expect(table).toMatchObject({ nodeRequestHeaders: ['rsc'] })
    })
  })
  describe('collectSwitchyardRouteTable', () => {
    let dir: string
    // Tests may run with NEXT_PRIVATE_TEST_HEADERS set; start each without
    // it and put the original back afterwards.
    const testHeaders = process.env.NEXT_PRIVATE_TEST_HEADERS
    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'switchyard-route-table-'))
      delete process.env.NEXT_PRIVATE_TEST_HEADERS
    })
    afterEach(() => {
      fs.rmSync(dir, { recursive: true, force: true })
      if (testHeaders === undefined) {
        delete process.env.NEXT_PRIVATE_TEST_HEADERS
      } else {
        process.env.NEXT_PRIVATE_TEST_HEADERS = testHeaders
      }
    })

    const config: SwitchyardConfig = {
      distDir: '.next',
      basePath: '',
      i18n: null,
      trailingSlash: false,
      compress: false,
      useFileSystemPublicRoutes: true,
      experimental: { goRoutes: true },
    }
    const collect = (
      overrides?: Partial<SwitchyardBuildOutput>,
      options: Partial<SwitchyardConfig> = {},
      staticAssetIndex?: Map<string, StaticAssetMeta>
    ) =>
      collectSwitchyardRouteTable({
        dir,
        config: { ...config, ...options },
        build: {
          proxyMatchers: undefined,
          customRoutes: {
            headers: [],
            onMatchHeaders: [],
            redirects: [],
            rewrites: { beforeFiles: [], afterFiles: [], fallback: [] },
          },
          publicFolderItems: new Set(),
          appFiles: new Set(['/api/health']),
          pageFiles: new Set(),
          dynamicRoutes: [],
          routeDefinitions: {
            appFile: new Map([
              [
                '/api/health',
                [
                  {
                    kind: RouteKind.APP_ROUTE_GO,
                    bundlePath: '',
                    filename: '',
                    page: '/api/health/route',
                    pathname: '/api/health',
                  },
                ],
              ],
            ]),
            pageFile: new Map(),
          },
          ...overrides,
        },
        staticAssetIndex,
      })

    it('indexes exact build files without Go routes, even with fallback rewrites', () => {
      const targets = [
        'chunk.js',
        'pic.avif',
        'font.ttf',
        'icon.ico',
        'a.gif',
        'script.sh',
        'service-worker/sw.js',
        '.hidden',
        'a b.js',
      ]
      const root = path.join(dir, '.next', 'static')
      for (const name of [...targets, 'public.txt']) {
        fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true })
        fs.writeFileSync(path.join(root, name), '')
      }
      const index = buildProductionStaticAssetIndex({
        publicDir: root,
        publicFiles: ['/public.txt'],
        nextStaticDir: root,
        nextStaticFiles: targets.map((name) => '/' + name),
        generateEtags: true,
        basePath: '',
      })
      const build = {
        customRoutes: {
          headers: [],
          onMatchHeaders: [],
          redirects: [],
          rewrites: {
            beforeFiles: [],
            afterFiles: [],
            fallback: [{ source: '/old', destination: '/new' }],
          },
        },
      }
      const table = collect(
        build,
        { experimental: { goRoutes: false }, compress: true },
        index
      )
      if ('reason' in table) throw new Error(table.reason)
      const [folder] = table.files
      expect(folder.root).toBe(root)
      expect(folder.cacheControl).toBe('public, max-age=31536000, immutable')
      expect(Object.keys(folder.entries)).toEqual(
        targets.slice(0, 6).map((name) => '/_next/static/' + name)
      )
      expect(folder.entries['/_next/static/chunk.js']).toEqual({
        name: 'chunk.js',
        contentType: 'application/javascript; charset=UTF-8',
        lastModified: index.get('/_next/static/chunk.js')?.lastModified,
        etag: expect.stringMatching(/^W\/"0-/),
        compressible: true,
      })
      expect(folder.entries['/_next/static/pic.avif'].compressible).toBe(false)
      expect(folder.entries['/_next/static/script.sh'].compressible).toBe(true)
      const deployed = collect(
        build,
        { basePath: '/docs', compress: true },
        index
      )
      if ('reason' in deployed) throw new Error(deployed.reason)
      expect(Object.keys(deployed.files[0].entries)).toEqual(
        Object.keys(folder.entries).map((key) => '/docs' + key)
      )
      expect(deployed.files[0].entries['/docs/_next/static/chunk.js']).toEqual(
        folder.entries['/_next/static/chunk.js']
      )
      expect(collect(build, { compress: false }, index)).toMatchObject({
        files: [
          { entries: { '/_next/static/chunk.js': { compressible: false } } },
        ],
      })
    })

    it('builds the table from the installed routes', () => {
      expect(collect()).toMatchObject({
        goExact: { '/api/health': '/api/health/route' },
      })
    })

    it('keeps requests on Node when the build declares a Proxy', () => {
      const proxyMatchers = [{ regexp: '^/.*$', originalSource: '/:path*' }]
      expect(collect({ proxyMatchers })).toEqual({
        reason: 'proxy',
      })
    })

    it('finds the instrumentation hook in the server output', () => {
      fs.mkdirSync(path.join(dir, '.next', 'server'), { recursive: true })
      fs.writeFileSync(
        path.join(dir, '.next', 'server', 'instrumentation.js'),
        ''
      )
      expect(collect()).toEqual({
        reason: 'instrumentation',
      })
    })

    it('reads NEXT_PRIVATE_TEST_HEADERS', () => {
      process.env.NEXT_PRIVATE_TEST_HEADERS = '1'
      expect(collect()).toEqual({
        reason: 'NEXT_PRIVATE_TEST_HEADERS',
      })
    })
  })
})
