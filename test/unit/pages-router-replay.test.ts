import { spawn } from 'child_process'
import { once } from 'events'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'fs/promises'
import { createServer } from 'http'
import { tmpdir } from 'os'
import { join } from 'path'

// Run the actual files handed to the agent, outside the app and without Next.
describe('Pages Router production replay', () => {
  let directory: string
  let port: string
  let version: string
  let regression: string
  const server = createServer((req, res) => {
    if (req.url === `/_next/static/${version}/_buildManifest.js`) {
      res.end(`manifest ${version}`)
      return
    }
    const french = req.headers['accept-language'] === 'fr'
    const cookie =
      regression !== 'cookie' && req.headers.cookie === 'NEXT_LOCALE=fr'
    if (req.url === '/' && (cookie || (french && !req.headers.cookie))) {
      res.writeHead(307, {
        Location: regression === 'redirect' ? '/wrong' : '/fr',
      })
    } else if (req.url === '/fr' && regression === 'alias') {
      res.statusCode = 404
    } else if (req.url === '/__next_upgrade_unknown_locale__') {
      res.statusCode = 404
      res.setHeader(
        'Cache-Control',
        regression === 'cache' ? 'public' : 'private'
      )
    } else {
      res.setHeader('Content-Type', 'text/html; charset=utf-8')
    }
    res.end(
      `<html lang="${req.url === '/fr' && regression !== 'language' ? 'fr' : 'en'}">local content</html>`
    )
  })

  beforeAll(async () => {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('No port')
    port = String(address.port)
  })
  afterAll(() => {
    server.close()
  })

  const save = (file: string, value: object) =>
    writeFile(join(directory, file), JSON.stringify(value))
  async function build(id: string, cacheComponents: boolean) {
    version = id
    await writeFile(join(directory, 'BUILD_ID'), id)
    await mkdir(join(directory, 'static', id), { recursive: true })
    await writeFile(
      join(directory, 'static', id, '_buildManifest.js'),
      `manifest ${id}`
    )
    await save('required-server-files.json', { config: { cacheComponents } })
    await save(
      'server/pages-manifest.json',
      id === 'original' ? { '/': 'pages/index.js' } : {}
    )
    if (id !== 'original')
      await save('app-path-routes-manifest.json', { '/page': '/' })
  }
  async function run(...args: string[]) {
    const child = spawn(process.execPath, ['check-pages-router.cjs', ...args], {
      cwd: directory,
    })
    let output = ''
    const collect = (chunk: Buffer) => {
      output += chunk.toString()
    }
    child.stdout.on('data', collect)
    child.stderr.on('data', collect)
    const [code] = await once(child, 'close')
    return { code, output }
  }
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'next-replay-'))
    regression = ''
    await mkdir(join(directory, 'server'))
    for (const name of ['check-pages-router', 'replay-pages-router']) {
      await copyFile(
        require.resolve(`next/dist/lib/upgrade/${name}`),
        join(
          directory,
          name === 'check-pages-router' ? `${name}.cjs` : `${name}.js`
        )
      )
    }
    await save('routes.json', {
      pages: [{ route: '/', file: 'pages/index.js' }],
      api: [],
      appPages: [],
      appHandlers: [],
      basePath: '',
      cacheComponents: false,
      distDir: '.',
      i18n: {
        locales: ['en', 'fr'],
        defaultLocale: 'en',
        localeDetection: true,
        domainRouting: false,
      },
    })
    await save('requests.json', { paths: { '/': ['/'] }, browser: [] })
    await save('progress.json', {
      '/': {
        outcome: 'migrated',
        evidence: 'checked the home page',
        buildId: 'new',
      },
    })
    await build('original', false)
  })
  afterEach(async () => {
    await rm(directory, { recursive: true, force: true })
  })

  it('requires fresh requests to the selected build rather than reusing a previous pass', async () => {
    expect(await run('--baseline', port)).toMatchObject({ code: 0 })
    expect((await run('--baseline', port)).code).toBe(1)
    await build('new', true)
    expect((await run()).code).toBe(1)
    expect(await run('--verify', port)).toMatchObject({ code: 0 })
    for (const [failure, field] of [
      ['alias', 'status'],
      ['redirect', 'location'],
      ['cookie', 'with conflicting locale cookie'],
      ['language', 'lang'],
      ['cache', 'cacheControl'],
    ]) {
      regression = failure
      expect(await run('--verify', port)).toMatchObject({
        code: 1,
        output: expect.stringContaining(field),
      })
    }
    regression = ''
    await build('later', true)
    expect(await run('--verify', port)).toMatchObject({
      code: 1,
      output: expect.stringContaining('"stale": ['),
    })
    version = 'stale'
    expect(await run('--verify', port)).toMatchObject({
      code: 1,
      output: expect.stringContaining('build manifest'),
    })
    const baseline = await readFile(join(directory, 'baseline.json'), 'utf8')
    expect(baseline).not.toContain('local content')
    expect(baseline).not.toContain('NEXT_LOCALE=')
  })

  it('does not infer cache adoption from an App page or accept pending evidence', async () => {
    expect((await run('--baseline', port)).code).toBe(0)
    await build('new', false)
    expect(await run('--verify', port)).toMatchObject({
      code: 1,
      output: expect.stringContaining('"cacheComponents": false'),
    })
    await build('new', true)
    await save('progress.json', {
      '/': {
        outcome: 'blocked',
        buildId: 'new',
        evidence: 'interaction failed',
      },
    })
    expect(await run('--verify', port)).toMatchObject({
      code: 1,
      output: expect.stringContaining('"unverified": ['),
    })
  })

  it('requires the original dynamic route to own the supplied sample', async () => {
    const routes = JSON.parse(
      await readFile(join(directory, 'routes.json'), 'utf8')
    )
    await save('routes.json', {
      ...routes,
      pages: [{ route: '/book/[id]', file: 'pages/book/[id].tsx' }],
      i18n: null,
    })
    await save('server/pages-manifest.json', {
      '/book/[id]': 'pages/book/[id].js',
    })
    await save('routes-manifest.json', {
      staticRoutes: [{ page: '/book/about' }],
      dynamicRoutes: [{ page: '/book/[id]', regex: '^/book/[^/]+$' }],
    })
    for (const path of ['/book/about', '/book/[id]', '/wrong/123']) {
      await save('requests.json', {
        paths: { '/book/[id]': [path] },
        browser: [],
      })
      expect((await run('--baseline', port)).code).toBe(1)
    }
    await save('requests.json', {
      paths: { '/book/[id]': ['/book/123?q=a&q=b'] },
      browser: [],
    })
    expect((await run('--baseline', port)).code).toBe(0)
  })

  it('rejects unsupported browser actions before capturing a baseline', async () => {
    const item = { path: '/', selector: 'main' }
    for (const invalid of [
      { step: [] },
      { steps: [{ action: 'submit', selector: 'main' }] },
      { steps: [{ click: 'button', action: 'reload', selector: 'main' }] },
      { steps: [{ click: 'button', selector: ' ' }] },
      { locale: 'not a locale' },
    ]) {
      await save('requests.json', {
        paths: { '/': ['/'] },
        browser: [{ ...item, ...invalid }],
      })
      expect(await run('--baseline', port)).toMatchObject({
        code: 1,
        output: expect.not.stringContaining('@playwright/test'),
      })
    }
  })

  it('rejects empty samples, off-origin paths and plan changes', async () => {
    for (const paths of [[], ['//example.org'], ['/unrelated']]) {
      await save('requests.json', { paths: { '/': paths }, browser: [] })
      expect((await run('--baseline', port)).code).toBe(1)
    }
    await save('requests.json', { paths: { '/': ['/'] }, browser: [] })
    expect((await run('--baseline', port)).code).toBe(0)
    await build('new', true)
    await save('requests.json', { paths: { '/': ['/?other'] }, browser: [] })
    expect((await run('--verify', port)).code).toBe(1)
  })
})
