import {
  createValidFileMatcher,
  findPageFile,
  getNativeRouteLanguage,
  isNativeRoute,
} from 'next/dist/server/lib/find-page-file'
import {
  getAppPageStaticInfo,
  getPagesPageStaticInfo,
} from 'next/dist/build/analysis/get-page-static-info'
import { createPagesMapping } from 'next/dist/build/route-discovery'
import { getPossibleMiddlewareFilenames } from 'next/dist/build/utils'
import { PAGE_TYPES } from 'next/dist/lib/page-types'
import { join } from 'path'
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
      '/app/users/[id]/route.rs',
      'app\\users\\[id]\\route.rs',
    ]) {
      expect(matcher.isAppRouterPage(path)).toBe(true)
      expect(matcher.isAppRouterRoute(path)).toBe(true)
    }
    for (const path of [
      '/app/page.go',
      '/app/layout.go',
      '/app/helper.go',
      '/app/proxy.go',
      '/app/page.rs',
      '/app/layout.rs',
      '/app/main.rs',
      '/app/lib.rs',
      '/app/proxy.rs',
      '/app/myroute.rs',
    ]) {
      expect(matcher.isAppRouterPage(path)).toBe(false)
    }
    expect(matcher.isPageFile('/pages/api/route.go')).toBe(false)
    expect(matcher.isPageFile('/pages/api/route.rs')).toBe(false)
  })
  it('tells which language a native route is written in', () => {
    expect(getNativeRouteLanguage('/app/a/route.go')).toBe('go')
    expect(getNativeRouteLanguage('/app/a/route.rs')).toBe('rust')
    expect(getNativeRouteLanguage('app\\a\\route.rs')).toBe('rust')
    expect(getNativeRouteLanguage('/app/a/route.ts')).toBeUndefined()
    expect(getNativeRouteLanguage('/app/a/route.rs.ts')).toBeUndefined()
    expect(isNativeRoute('/app/a/route.rs')).toBe(true)
    expect(isNativeRoute('/app/a/page.rs')).toBe(false)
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
  it('maps grouped Rust routes without changing page extensions', async () => {
    const mapped = await createPagesMapping({
      isDev: true,
      pageExtensions: ['tsx', 'ts'],
      pagePaths: ['(group)/[id]/route.rs'],
      pagesType: PAGE_TYPES.APP,
      pagesDir: '/app',
      appDir: '/app',
      appDirOnly: false,
    })
    expect(mapped['(group)/[id]/route']).toContain('route.rs')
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
    } finally {
      if (saved === undefined) delete process.env.TURBOPACK
      else process.env.TURBOPACK = saved
    }
  })
  it('requires Turbopack for Rust routes and leaves opt-in validation to Rust', async () => {
    const saved = process.env.TURBOPACK
    try {
      delete process.env.TURBOPACK
      await expect(
        getAppPageStaticInfo({
          pageFilePath: '/app/route.rs',
          nextConfig: { experimental: { rustRoutes: true } },
          isDev: true,
          page: '/route',
          pageType: PAGE_TYPES.APP,
        })
      ).rejects.toThrow('route.rs requires Turbopack')
      process.env.TURBOPACK = '1'
      await expect(
        getAppPageStaticInfo({
          pageFilePath: '/app/route.rs',
          nextConfig: {},
          isDev: true,
          page: '/route',
          pageType: PAGE_TYPES.APP,
        })
      ).resolves.toMatchObject({
        type: PAGE_TYPES.APP,
        config: { dynamic: 'force-dynamic' },
      })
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
  it('finds a Rust route through the filesystem ensure fallback', async () => {
    const result = await findPagePathData(
      __dirname,
      '/rust/route',
      ['ts'],
      undefined,
      join(__dirname, 'app'),
      false
    )
    expect(result.page).toBe('/rust/route')
    expect(normalizePathSep(result.filename)).toContain('/app/rust/route.rs')
    await expect(
      findPageFile(join(__dirname, 'app'), '/rust/route', ['ts'], true)
    ).resolves.toBe('rust/route.rs')
    // Rust handlers are App Router only, like Go handlers.
    await expect(
      findPageFile(join(__dirname, 'app'), '/rust/route', ['ts'], false)
    ).resolves.toBeNull()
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
