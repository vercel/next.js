import { join } from 'node:path'
import { summarizeRouteReads } from '../../packages/next/src/cli/next-check-route-source'
import {
  formatGraph,
  queryRouteGraph,
  type RouteManifest,
} from '@next/route-graph'

const root = join(__dirname, 'fixtures', 'next-route-graph')
const page = 'src/app/(catalog)/items/[id]/page.jsx'
const manifest: RouteManifest = {
  entries: [
    { kind: 'page', route: '/items/[id]', filePath: page },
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
  it('shows the source boundary for each read and limits repeated output', () => {
    const row = (kind: string, depth: number, line: number, detail = kind) => ({
      kind,
      detail,
      depth,
      file: 'app/page.tsx',
      line,
      column: 1,
    })
    const rows = [
      row('page', 0, 1),
      row('boundary', 1, 2),
      row('component', 2, 3),
      row('await', 3, 4, 'load()'),
      row('await', 3, 4, 'load()'),
      row('await', 1, 5, 'session()'),
      row('read', 1, 6),
      row('read', 1, 7),
    ]
    const summary = summarizeRouteReads(rows)
    expect(summary.more).toBe(false)
    expect(summary.reads).toHaveLength(4)
    expect(summary.reads[0]).toEqual({
      site: 'await load()',
      location: 'app/page.tsx:4:1',
      boundary: 'app/page.tsx:2:1',
    })
    expect(summary.reads[1].boundary).toBeUndefined()
    expect(summarizeRouteReads([...rows, row('read', 1, 8)])).toEqual({
      ...summary,
      more: true,
    })
  })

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
      expect.objectContaining({ kind: 'render', detail: 'Page', file: page }),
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
