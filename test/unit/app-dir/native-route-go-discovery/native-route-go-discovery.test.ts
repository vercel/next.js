import {
  createValidFileMatcher,
  findPageFile,
} from 'next/dist/server/lib/find-page-file'
import {
  getAppPageStaticInfo,
  getPagesPageStaticInfo,
} from 'next/dist/build/analysis/get-page-static-info'
import { createPagesMapping } from 'next/dist/build/route-discovery'
import { getPossibleMiddlewareFilenames } from 'next/dist/build/utils'
import { PAGE_TYPES } from 'next/dist/lib/page-types'
import { join, sep } from 'path'
import { normalizePathSep } from 'next/dist/shared/lib/page-path/normalize-path-sep'
const {
  findPagePathData,
} = require('next/dist/server/dev/on-demand-entry-handler')

describe('native route discovery', () => {
  const matcher = createValidFileMatcher(['tsx', 'ts', 'jsx', 'js'], '/app')
  it('recognizes only the native route convention, including Windows separators', () => {
    for (const path of [
      '/app/users/[id]/route.go',
      'app\\users\\[id]\\route.go',
    ]) {
      expect(matcher.isAppRouterPage(path)).toBe(true)
      expect(matcher.isAppRouterRoute(path)).toBe(true)
    }
    for (const path of ['/app/layout.go', '/app/helper.go', '/app/proxy.go']) {
      expect(matcher.isAppRouterPage(path)).toBe(false)
    }
    // page.go is a (dynamic, SSR-only) page rendered by a Go worker.
    expect(matcher.isAppRouterPage('/app/page.go')).toBe(true)
    expect(matcher.isAppRouterPage('/app/nested/page.go')).toBe(true)
    expect(matcher.isPageFile('/app' + sep + 'page.go')).toBe(true)
    expect(matcher.isPageFile('/pages/api/route.go')).toBe(false)
    // layout.go is a layout (not a page): tracked for watching/layout
    // discovery, rendered by the Go worker at request time.
    expect(matcher.isAppLayoutPage('/app/layout.go')).toBe(true)
    expect(matcher.isAppLayoutPage('/app/page.go')).toBe(false)
    expect(matcher.isPageFile('/app' + sep + 'layout.go')).toBe(true)
    // Nested layout.go is not a convention file (root layout only).
    expect(matcher.isAppLayoutPage('/app/foo/layout.go')).toBe(false)
    expect(matcher.isPageFile('/app/foo' + sep + 'layout.go')).toBe(false)
  })
  it('maps grouped Go routes without changing page extensions', async () => {
    const mapped = await createPagesMapping({
      isDev: true,
      pageExtensions: ['tsx', 'ts'],
      pagePaths: ['(group)/[id]/route.go'],
      pagesType: PAGE_TYPES.APP,
      pagesDir: '/app',
      appDir: '/app',
      appDirOnly: false,
    })
    expect(mapped['(group)/[id]/route']).toContain('route.go')
  })
  it('requires Turbopack and leaves opt-in validation to Rust', async () => {
    const saved = process.env.TURBOPACK
    try {
      delete process.env.TURBOPACK
      await expect(
        getAppPageStaticInfo({
          pageFilePath: '/app/route.go',
          nextConfig: { experimental: { goRoutes: true } },
          isDev: true,
          page: '/route',
          pageType: PAGE_TYPES.APP,
        })
      ).rejects.toThrow('requires Turbopack')
      for (const pageFilePath of ['/app/page.go', '/app/layout.go']) {
        await expect(
          getAppPageStaticInfo({
            pageFilePath,
            nextConfig: { experimental: { goRoutes: true } },
            isDev: true,
            page: '/route',
            pageType: PAGE_TYPES.APP,
          })
        ).rejects.toThrow('requires Turbopack')
      }
      process.env.TURBOPACK = '1'
      await expect(
        getAppPageStaticInfo({
          pageFilePath: '/app/route.go',
          nextConfig: {},
          isDev: true,
          page: '/route',
          pageType: PAGE_TYPES.APP,
        })
      ).resolves.toMatchObject({
        type: PAGE_TYPES.APP,
        config: { dynamic: 'force-dynamic' },
      })
      // page.go/layout.go share the Turbopack-only, force-dynamic treatment.
      for (const pageFilePath of ['/app/page.go', '/app/layout.go']) {
        await expect(
          getAppPageStaticInfo({
            pageFilePath,
            nextConfig: { experimental: { goRoutes: true } },
            isDev: true,
            page: '/route',
            pageType: PAGE_TYPES.APP,
          })
        ).resolves.toMatchObject({
          type: PAGE_TYPES.APP,
          config: { dynamic: 'force-dynamic' },
        })
      }
    } finally {
      if (saved === undefined) delete process.env.TURBOPACK
      else process.env.TURBOPACK = saved
    }
  })
  it('normalizes the native filesystem ensure fallback', async () => {
    const result = await findPagePathData(
      __dirname,
      '/native/route',
      ['ts'],
      undefined,
      join(__dirname, 'app'),
      false
    )
    expect(result.page).toBe('/native/route')
    expect(normalizePathSep(result.filename)).toContain('/app/native/route.go')
  })
  it('resolves root Go proxies without enabling Go Pages routes', async () => {
    await expect(
      findPageFile(__dirname, '/proxy', ['ts'], false, { goProxy: true })
    ).resolves.toBe('proxy.go')
    await expect(
      findPageFile(__dirname, '/proxy', ['ts'], false)
    ).resolves.toBeNull()
    const result = await findPagePathData(
      __dirname,
      '/proxy',
      ['ts'],
      undefined,
      join(__dirname, 'app'),
      false,
      false,
      true
    )
    expect(result.page).toBe('/proxy')
    expect(normalizePathSep(result.filename)).toBe(
      normalizePathSep(join(__dirname, 'proxy.go'))
    )
  })
  it('ignores root proxy.go files unless Go routes are enabled', async () => {
    // An unrelated Go module may share the project root.
    await expect(
      findPagePathData(
        __dirname,
        '/proxy',
        ['ts'],
        undefined,
        join(__dirname, 'app'),
        false
      )
    ).rejects.toThrow('Cannot find module for page: /proxy')
    expect(
      getPossibleMiddlewareFilenames(__dirname, ['ts']).map((file) =>
        normalizePathSep(file)
      )
    ).not.toContain(normalizePathSep(join(__dirname, 'proxy.go')))
    expect(
      getPossibleMiddlewareFilenames(__dirname, ['ts'], true).map((file) =>
        normalizePathSep(file)
      )
    ).toContain(normalizePathSep(join(__dirname, 'proxy.go')))
  })
  it('requires opt-in and Turbopack for Go proxies, and uses an all-paths matcher', async () => {
    const saved = process.env.TURBOPACK
    const params = {
      pageFilePath: '/project/proxy.go',
      nextConfig: {},
      isDev: false,
      page: '/proxy',
      pageType: PAGE_TYPES.ROOT,
    }
    try {
      delete process.env.TURBOPACK
      await expect(getPagesPageStaticInfo(params)).rejects.toThrow(
        'proxy.go requires Turbopack'
      )
      process.env.TURBOPACK = '1'
      await expect(getPagesPageStaticInfo(params)).rejects.toThrow(
        'experimental.goRoutes'
      )
      const defaults = await getPagesPageStaticInfo({
        ...params,
        nextConfig: { experimental: { goRoutes: true } },
      })
      expect(defaults.middleware!.matchers![0].originalSource).toBe('/:path*')
    } finally {
      if (saved === undefined) delete process.env.TURBOPACK
      else process.env.TURBOPACK = saved
    }
  })
  it('resolves Go and TS handlers while Rust diagnoses conflicts', async () => {
    await expect(
      findPageFile(join(__dirname, 'app'), '/route', ['ts'], true)
    ).resolves.toContain('route.ts')
  })
})
