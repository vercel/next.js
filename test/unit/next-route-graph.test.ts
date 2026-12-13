import {
  formatGraph,
  queryRouteGraph,
  type RouteManifest,
} from '../../packages/next-route-graph/src'

import { execFileSync, spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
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

describe('next check route graph integration', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'next-check-graph-'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('skips the query when the project has no graph package', () => {
    // Node initializes NODE_PATH at startup. Simulate an app outside the pnpm
    // workspace, where the companion is absent from every module search path.
    execFileSync(
      process.execPath,
      [
        '--no-global-search-paths',
        '-e',
        "const {loadRouteGraph} = require(process.argv[1]); require('node:assert/strict').equal(loadRouteGraph(process.cwd()), undefined)",
        require.resolve('next/dist/cli/next-check-route-source'),
      ],
      { cwd: dir }
    )
  })

  it('traces a page and audits a project with the installed companion', async () => {
    const modules = path.join(dir, 'node_modules/@next')
    await mkdir(modules, { recursive: true })
    const companion = path.resolve(__dirname, '../../packages/next-route-graph')
    await symlink(companion, path.join(modules, 'route-graph'), 'junction')
    await mkdir(path.join(dir, 'app'))
    await writeFile(
      path.join(dir, 'app/page.tsx'),
      [
        "import { read } from '../data'",
        'export default async function Orders() { return <div>{await read()}</div> }',
      ].join('\n')
    )
    await writeFile(
      path.join(dir, 'data.ts'),
      [
        "import { cookies } from 'next/headers'",
        "export async function read() { 'use cache'; return cookies() }",
      ].join('\n')
    )
    const result = page('/')
    await attachRouteSource(loadRouteGraph(dir)!, [result], '')
    expect(result.source).toMatchObject({
      file: 'app/page.tsx',
      sites: expect.arrayContaining([
        expect.objectContaining({ label: 'await read()' }),
      ]),
    })
    const audit = () =>
      spawnSync(
        process.execPath,
        [path.join(companion, 'cli.js'), 'audit', '--json'],
        { cwd: dir, encoding: 'utf8' }
      )
    const before = audit()
    expect(before.status).toBe(1)
    expect(JSON.parse(before.stdout).diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          ruleId: 'next/no-dynamic-in-cache',
          location: expect.objectContaining({ file: '/data.ts', line: 2 }),
        }),
      ])
    )
    await writeFile(
      path.join(dir, 'data.ts'),
      "export async function read() { 'use cache'; return 'orders' }"
    )
    const after = audit()
    expect(after.status).toBe(0)
    expect(JSON.parse(after.stdout).diagnostics).toEqual([])
  })

  it('follows a cached reader and action through table imports and helper calls', async () => {
    const cli = path.resolve(
      __dirname,
      '../../packages/next-route-graph/cli.js'
    )
    await writeFile(
      path.join(dir, 'next-route-graph.config.json'),
      JSON.stringify({ plugins: ['drizzle'] })
    )
    await writeFile(
      path.join(dir, 'schema.ts'),
      "import { pgTable } from 'drizzle-orm/pg-core'; export const orders=pgTable('orders', {})"
    )
    await writeFile(
      path.join(dir, 'orders.ts'),
      [
        "import {cacheTag} from 'next/cache'",
        "import {orders} from './schema'",
        'export function write() { return db.insert(orders).values({}) }',
        "export async function list() { 'use cache'; cacheTag('orders'); return db.select().from(orders) }",
      ].join('\n')
    )
    const action = path.join(dir, 'actions.ts')
    const source = [
      "'use server'",
      "import {updateTag} from 'next/cache'",
      "import {write} from './orders'",
    ].join('\n')
    const audit = () => {
      const result = spawnSync(process.execPath, [cli, 'audit', '--json'], {
        cwd: dir,
        encoding: 'utf8',
      })
      expect(result.status).toBe(0)
      return JSON.parse(result.stdout).diagnostics
    }
    await writeFile(
      action,
      source + '\nexport async function save(){ await write() }'
    )
    expect(audit()).toEqual([
      expect.objectContaining({
        ruleId: 'cache/no-uninvalidated-table-write',
        severity: 'warn',
      }),
    ])
    await writeFile(
      action,
      source +
        "\nexport async function save(){ await write(); updateTag('orders') }"
    )
    expect(audit()).toEqual([])
  })

  it('keeps runtime results when the route graph query fails', async () => {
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
    ).toMatch(/could not trace/i)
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
      schema: 'next-route-graph/1',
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

const root = path.join(__dirname, 'fixtures', 'next-route-graph')
const itemPage = 'src/app/(catalog)/items/[id]/page.jsx'
const manifest: RouteManifest = {
  entries: [
    { kind: 'page', route: '/items/[id]', filePath: itemPage },
    { kind: 'page', route: '/', filePath: 'src/app/@sidebar/page.jsx' },
    {
      kind: 'handler',
      route: '/api/items',
      filePath: 'src/app/api/items/route.js',
    },
  ],
  layouts: ['src/app/layout.jsx', 'src/app/(other)/layout.jsx'],
  appDir: 'src/app',
  pageExtensions: ['tsx', 'ts', 'jsx', 'js'],
  distDir: '.next',
  tsconfigPath: 'tsconfig.json',
}

const query = (lens: string, target?: string) =>
  queryRouteGraph(root, manifest, lens, target)

describe('next route graph', () => {
  it('lists discovered patterns in order without reading the project', async () => {
    const rows = await queryRouteGraph('/missing', manifest, 'routes')
    expect(rows.map((r) => [r.kind, r.detail])).toEqual([
      ['page', '/'],
      ['handler', '/api/items'],
      ['page', '/items/[id]'],
    ])
  })

  it('traces a grouped route through its layout, loading file and imported components', async () => {
    const rows = await query('traps', '/items/[id]')
    expect(rows.map((row) => [row.kind, row.detail, row.depth])).toEqual([
      ['layout', 'Layout', 0],
      ['boundary', 'fallback="layout"', 1],
      ['boundary', 'loading (segment fallback)', 2],
      ['page', 'Page', 3],
      ['await', 'getHeading()', 4],
      ['call', 'getHeading', 4],
      ['boundary', 'fallback="item"', 4],
      ['component', 'Item', 5],
      ['await', 'read()', 6],
      ['call', 'loadItem', 6],
      ['read', 'fetch', 7],
    ])
    expect(rows.find((row) => row.detail === 'Item')).toMatchObject({
      file: 'src/ui/cards.jsx',
      line: 3,
    })
    expect(formatGraph(rows)).toContain('await read()  src/ui/cards.jsx:4:')
  })

  it('follows named slots without mistaking a local component for React.Suspense', async () => {
    const rows = await query('traps', '/')
    expect(rows.filter((r) => r.kind === 'boundary')).toHaveLength(1)
    expect(
      rows.some((r) => r.kind === 'component' && r.detail === 'Suspense')
    ).toBe(true)
  })

  it('keeps JSX returned by a helper under its boundary and stops recursive calls', async () => {
    const rows = await queryRouteGraph(
      root,
      {
        ...manifest,
        entries: [
          {
            kind: 'page',
            route: '/details',
            filePath: 'src/app/details/page.jsx',
          },
        ],
        layouts: [],
      },
      'traps',
      '/details'
    )
    expect(rows.map((r) => [r.kind, r.detail, r.depth])).toEqual([
      ['page', 'Page', 0],
      ['call', 'recurse', 1],
      ['unresolved', 'Recursive call to recurse', 2],
      ['call', 'getDetails', 1],
      ['boundary', 'fallback={null}', 1],
      ['component', 'Details', 2],
      ['await', 'readCookies()', 3],
      ['read', 'readCookies', 3],
    ])
  })

  it('resolves calls across import aliases and distinguishes same-named functions', async () => {
    const rows = await query('callers', 'src/ui/data.js#loadItem')
    expect(rows.map((r) => [r.kind, r.file, r.detail])).toEqual([
      ['call', 'src/ui/cards.jsx', 'Item'],
      ['call', 'src/ui/cards.jsx', 'Preview'],
    ])
    const renders = await query('callers', 'src/ui/cards.jsx#Item')
    expect(renders).toEqual([
      expect.objectContaining({
        kind: 'render',
        detail: 'Page',
        file: itemPage,
      }),
    ])
  })

  it('finds peers by shared resolved definitions', async () => {
    expect(await query('peers', 'src/ui/cards.jsx#Item')).toEqual([
      expect.objectContaining({
        kind: 'peer',
        detail: 'Preview (shares loadItem)',
        file: 'src/ui/cards.jsx',
      }),
    ])
    expect(await query('peers', 'src/ui/other.js#otherItem')).toEqual([])
    expect(formatGraph([])).toBe('No matching sites.')
  })

  it('rejects malformed and missing targets, and handlers used as pages', async () => {
    await expect(query('routes', '/')).rejects.toThrow('no target')
    await expect(query('traps', '/api/items')).rejects.toThrow('page pattern')
    await expect(query('traps', '/items/42')).rejects.toThrow('page pattern')
    await expect(query('callers', 'Item')).rejects.toThrow('#<symbol>')
    await expect(query('peers', 'src/ui/cards.jsx#Missing')).rejects.toThrow(
      'No project function'
    )
  })
})
