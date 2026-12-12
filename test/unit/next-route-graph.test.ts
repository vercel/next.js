import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  attachRouteSource,
  findTurbograph,
} from '../../packages/next/src/cli/next-check-route-source'
import type { RouteResult } from '../../packages/next/src/cli/next-check'

const page = (route: string): RouteResult => ({
  route,
  status: 200,
  errors: [],
})

describe('next check Turbograph integration', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'next-check-graph-'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('skips the query when the project has no graph package', () => {
    expect(findTurbograph(dir)).toBeUndefined()
  })

  it('resolves the native binary nested under the SDK without loading the SDK', async () => {
    const sdk = path.join(dir, 'node_modules/@vercel/turbograph')
    const binDir = path.join(
      sdk,
      'node_modules',
      '@vercel',
      `turbograph-${process.platform}-${process.arch}`,
      'bin'
    )
    await mkdir(binDir, { recursive: true })
    await writeFile(path.join(sdk, 'package.json'), '{}')
    const binary = path.join(binDir, 'turbograph')
    await writeFile(binary, '')
    expect(findTurbograph(dir)).toBe(await realpath(binary))
  })

  it('keeps runtime results when the graph executable is unavailable', async () => {
    const route = page('/orders')
    expect(
      await attachRouteSource(dir, path.join(dir, 'absent'), [route], '')
    ).toMatch(/could not trace/)
    expect(route).toEqual(page('/orders'))
  })

  it('queries each named target once and bounds the trace from the CLI', async () => {
    const tree = {
      kind: 'route',
      note: '/app/orders/page.tsx',
      children: Array.from({ length: 5 }, (_, i) => ({
        kind: 'active',
        label: 'await read()',
        site: `/lib/orders.ts:${i + 1}:1`,
        note: 'request data',
        children: [],
      })),
    }
    const report = {
      schema: 'turbograph-query/1',
      query: 'traps',
      exhaustive: false,
      results: [tree],
    }
    // Node is a portable executable. Its first argument, "query", loads this fixture.
    await writeFile(
      path.join(dir, 'query'),
      [
        "require('node:assert/strict').deepEqual(process.argv.slice(2), ['traps', '/orders', '--json'])",
        "require('node:fs').writeFileSync('queried', '', { flag: 'wx' })",
        `console.log(${JSON.stringify(JSON.stringify(report))})`,
      ].join('\n')
    )
    const routes = [page('/shop/orders'), page('/shop/orders?filter=open')]
    expect(
      await attachRouteSource(dir, process.execPath, routes, '/shop')
    ).toBeUndefined()
    expect(routes[0].source).toEqual({
      file: 'app/orders/page.tsx',
      partial: true,
      truncated: true,
      sites: tree.children.slice(0, 4).map((node) => ({
        label: node.label,
        location: node.site.slice(1),
        detail: node.note,
      })),
    })
    expect(routes[1].source).toEqual(routes[0].source)
  })
})
