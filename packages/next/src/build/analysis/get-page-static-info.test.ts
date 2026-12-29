import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PAGE_TYPES } from '../../lib/page-types'
import { installBindings } from '../swc/install-bindings'
import {
  getMiddlewareMatchers,
  getPagesPageStaticInfo,
} from './get-page-static-info'

describe('get-page-static-infos', () => {
  describe('getMiddlewareMatchers', () => {
    it('sets originalSource with one matcher', () => {
      const matchers = '/middleware/path'
      const expected = [
        {
          originalSource: '/middleware/path',
          regexp:
            '^(?:\\/(_next\\/data\\/[^/]{1,}))?\\/middleware\\/path(\\.json|\\.rsc|\\.segments\\/.+\\.segment\\.rsc)?[\\/#\\?]?$',
        },
      ]
      const result = getMiddlewareMatchers(matchers, { i18n: undefined })
      expect(result).toStrictEqual(expected)
    })

    it('sets originalSource with multiple matchers', () => {
      const matchers = ['/middleware/path', '/middleware/another-path']
      const expected = [
        {
          originalSource: '/middleware/path',
          regexp:
            '^(?:\\/(_next\\/data\\/[^/]{1,}))?\\/middleware\\/path(\\.json|\\.rsc|\\.segments\\/.+\\.segment\\.rsc)?[\\/#\\?]?$',
        },
        {
          originalSource: '/middleware/another-path',
          regexp:
            '^(?:\\/(_next\\/data\\/[^/]{1,}))?\\/middleware\\/another-path(\\.json|\\.rsc|\\.segments\\/.+\\.segment\\.rsc)?[\\/#\\?]?$',
        },
      ]
      const result = getMiddlewareMatchers(matchers, { i18n: undefined })
      expect(result).toStrictEqual(expected)
    })

    it('matches /:id and transport variants for the same route', () => {
      const matchers = ['/:id']
      const result = getMiddlewareMatchers(matchers, { i18n: undefined })[0]
        .regexp
      const regex = new RegExp(result)
      expect(regex.test('/apple')).toBe(true)
      expect(regex.test('/apple.json')).toBe(true)
      expect(regex.test('/apple.rsc')).toBe(true)
    })

    it('matches App Router segment-prefetch routes for static matchers', () => {
      const regex = new RegExp(
        getMiddlewareMatchers('/dashboard', { i18n: undefined })[0].regexp
      )

      expect(regex.test('/dashboard.rsc')).toBe(true)
      expect(
        regex.test('/dashboard.segments/$c$children/__PAGE__.segment.rsc')
      ).toBe(true)
      expect(
        regex.test('/settings.segments/$c$children/__PAGE__.segment.rsc')
      ).toBe(false)
    })

    it('matches App Router segment-prefetch routes for nested matchers', () => {
      const regex = new RegExp(
        getMiddlewareMatchers('/dashboard/:path*', {
          i18n: undefined,
        })[0].regexp
      )

      expect(
        regex.test(
          '/dashboard/settings.segments/$c$children/__PAGE__.segment.rsc'
        )
      ).toBe(true)
      expect(
        regex.test(
          '/marketing/settings.segments/$c$children/__PAGE__.segment.rsc'
        )
      ).toBe(false)
    })

    it('matches the root App Router segment-prefetch transport route', () => {
      const regex = new RegExp(
        getMiddlewareMatchers('/', { i18n: undefined })[0].regexp
      )

      expect(regex.test('/index.rsc')).toBe(true)
      expect(
        regex.test('/index.segments/$c$children/__PAGE__.segment.rsc')
      ).toBe(true)
    })
  })

  describe('validateMiddlewareProxyExports', () => {
    let tempDir: string

    beforeAll(async () => {
      await installBindings()
    })

    beforeEach(() => {
      tempDir = mkdtempSync(join(tmpdir(), 'next-static-info-test-'))
    })

    afterEach(() => {
      rmSync(tempDir, { recursive: true, force: true })
    })

    async function runValidation(page: string, source: string) {
      const filePath = join(
        tempDir,
        page.endsWith('proxy') ? 'proxy.ts' : 'middleware.ts'
      )
      writeFileSync(filePath, source, 'utf8')
      return getPagesPageStaticInfo({
        page,
        pageFilePath: filePath,
        nextConfig: {},
        pageType: PAGE_TYPES.PAGES,
        isDev: false,
      })
    }

    it('accepts ESM default re-exports in middleware and proxy', async () => {
      await expect(
        runValidation(
          '/src/middleware',
          `export { default } from 'next-auth/middleware'\n`
        )
      ).resolves.toBeDefined()

      await expect(
        runValidation(
          '/src/proxy',
          `export { handler as default } from './handler'\nexport const config = { matcher: ['/dashboard/:path*'] }\n`
        )
      ).resolves.toBeDefined()
    })

    it('accepts namespace star re-exports and secondary variable declarators', async () => {
      await expect(
        runValidation('/middleware', `export * from './middleware-impl'\n`)
      ).resolves.toBeDefined()

      await expect(
        runValidation('/proxy', `export const helper = 1, proxy = () => {}\n`)
      ).resolves.toBeDefined()
    })

    it('still rejects middleware/proxy files without a valid export', async () => {
      await expect(
        runValidation(
          '/middleware',
          `export const config = { matcher: ['/'] }\nexport { other } from './other'\n`
        )
      ).rejects.toThrow(
        /must export a function, either as a default export or as a named "middleware" export/
      )
    })
  })
})
