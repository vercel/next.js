import { spawnSync } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  attachRouteSource,
  loadRouteGraph,
} from 'next/dist/cli/next-check-route-source'
import type { RouteResult } from 'next/dist/cli/next-check'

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
    expect(loadRouteGraph(dir)).toBeUndefined()
  })

  it('uses the pinned native peer nested under the engine for both operations', async () => {
    const modules = path.join(dir, 'node_modules')
    const adapter = path.join(modules, '@next/route-graph')
    const engine = path.join(modules, '@vercel/turbograph')
    const binary = path.join(
      engine,
      'node_modules/@vercel',
      `turbograph-${process.platform}-${process.arch}`
    )
    await mkdir(adapter, { recursive: true })
    await mkdir(binary, { recursive: true })
    for (const file of ['index.js', 'cli.js', 'package.json']) {
      await copyFile(
        path.join(__dirname, '../../packages/next-route-graph', file),
        path.join(adapter, file)
      )
    }
    await writeFile(
      path.join(engine, 'package.json'),
      JSON.stringify({ version: '0.10.0' })
    )
    await writeFile(
      path.join(binary, 'package.json'),
      JSON.stringify({
        version: '0.10.0',
        exports: {
          './package.json': './package.json',
          './bin/turbograph': './node.exe',
        },
      })
    )
    await copyFile(process.execPath, path.join(binary, 'node.exe'))
    await writeFile(
      path.join(dir, 'query'),
      'console.log(JSON.stringify(process.argv.slice(2)))'
    )
    await writeFile(
      path.join(dir, 'check'),
      'console.log(JSON.stringify(process.argv.slice(2))); process.exitCode = 1'
    )
    const graph = loadRouteGraph(dir)!
    expect(JSON.parse(await graph.queryRoute('/orders', 8000))).toEqual([
      'traps',
      '/orders',
      '--json',
    ])
    const audit = spawnSync(
      process.execPath,
      [path.join(adapter, 'cli.js'), 'audit', '--json'],
      { cwd: dir, encoding: 'utf8' }
    )
    expect(JSON.parse(audit.stdout)).toEqual(['--json'])
    expect(audit.status).toBe(1)
  })

  it('keeps runtime results when the graph executable is unavailable', async () => {
    const route = page('/orders')
    expect(
      await attachRouteSource(
        {
          queryRoute: async () => {
            throw new Error('query failed')
          },
        },
        [route],
        ''
      )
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
    const queryRoute = jest.fn().mockResolvedValue(JSON.stringify(report))
    const routes = [page('/shop/orders'), page('/shop/orders?filter=open')]
    expect(
      await attachRouteSource({ queryRoute }, routes, '/shop')
    ).toBeUndefined()
    expect(queryRoute).toHaveBeenCalledTimes(1)
    expect(queryRoute).toHaveBeenCalledWith('/orders', expect.any(Number))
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
