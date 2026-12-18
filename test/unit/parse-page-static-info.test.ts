import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import {
  getAppPageStaticInfo,
  getPagesPageStaticInfo,
} from 'next/dist/build/analysis/get-page-static-info'
import { installBindings } from 'next/dist/build/swc/install-bindings'
import { PAGE_TYPES } from 'next/dist/lib/page-types'
import { join } from 'path'

const fixtureDir = join(__dirname, 'fixtures')

function createNextConfig() {
  return {}
}

describe('parse page static info', () => {
  beforeAll(async () => {
    await installBindings()
  })
  describe('dynamic route handler eligibility', () => {
    let dir: string
    beforeAll(() => {
      dir = mkdtempSync(join(tmpdir(), 'route-static-info-'))
    })
    afterAll(() => rmSync(dir, { recursive: true, force: true }))

    async function analyze(
      source: string,
      nextConfig = {},
      page = '/api/route'
    ) {
      const pageFilePath = join(dir, 'route.ts')
      writeFileSync(pageFilePath, source)
      return (
        await getAppPageStaticInfo({
          page,
          pageFilePath,
          nextConfig,
          pageType: PAGE_TYPES.APP,
          isDev: false,
        })
      ).dynamicRouteHandler
    }

    const handler = 'export const maxDuration = 30; export function GET() {}\n'
    it('only optimizes handlers already parsed for static info', async () => {
      expect(await analyze('export function GET() {}')).toBeUndefined()
      expect(await analyze(handler)).toBe('default')
      expect(await analyze('export const GET = (')).toBeUndefined()
      expect(await analyze('export const POST = 42')).toBeUndefined()
      expect(await analyze('export function helper() {}')).toBeUndefined()
    })

    it.each([
      `export const runtime = 'edge'`,
      `export const dynamic = 'error'`,
      `export const dynamic = 'force-static'`,
      `export const revalidate = 0`,
      `export const revalidate = false`,
      `export const dynamicParams = false`,
      `export const fetchCache = 'force-cache'`,
      `export function generateStaticParams() {}`,
      `const f = () => []; export { f as generateStaticParams }`,
      `const ttl = 30; export { ttl as revalidate }`,
      `export { POST } from './other'`,
      `export * from './other'`,
      `export default function handler() {}`,
      `export function post() {}`,
      `export const { dynamic } = settings`,
    ])('falls back for %s', async (extra) => {
      expect(await analyze(handler + extra)).toBeUndefined()
    })

    it('keeps metadata, static export and Cache Components on the normal path', async () => {
      expect(await analyze(handler, {}, '/robots.txt/route')).toBeUndefined()
      expect(await analyze(handler, { output: 'export' })).toBeUndefined()
      expect(await analyze(handler, { cacheComponents: true })).toBeUndefined()
    })
  })

  it('should parse nodejs runtime correctly', async () => {
    const { runtime } = await getPagesPageStaticInfo({
      page: 'nodejs-ssr',
      pageFilePath: join(fixtureDir, 'page-runtime/nodejs-ssr.js'),
      nextConfig: createNextConfig(),
      pageType: PAGE_TYPES.PAGES,
      isDev: false,
    })
    expect(runtime).toBe('nodejs')
  })

  it('should parse static runtime correctly', async () => {
    const { runtime } = await getPagesPageStaticInfo({
      page: 'nodejs',
      pageFilePath: join(fixtureDir, 'page-runtime/nodejs.js'),
      nextConfig: createNextConfig(),
      pageType: PAGE_TYPES.PAGES,
      isDev: false,
    })
    expect(runtime).toBe('nodejs')
  })

  it('should parse edge runtime correctly', async () => {
    const { runtime } = await getPagesPageStaticInfo({
      page: 'edge',
      pageFilePath: join(fixtureDir, 'page-runtime/edge.js'),
      nextConfig: createNextConfig(),
      pageType: PAGE_TYPES.PAGES,
      isDev: false,
    })
    expect(runtime).toBe('experimental-edge')
  })

  it('should return undefined if no runtime is specified', async () => {
    const { runtime } = await getPagesPageStaticInfo({
      page: 'static',
      pageFilePath: join(fixtureDir, 'page-runtime/static.js'),
      nextConfig: createNextConfig(),
      pageType: PAGE_TYPES.PAGES,
      isDev: false,
    })
    expect(runtime).toBe(undefined)
  })
})
