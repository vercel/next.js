import { spawn } from 'child_process'
import { once } from 'events'
import {
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'fs/promises'
import { createServer } from 'http'
import { tmpdir } from 'os'
import { dirname, join } from 'path'

// Run the actual files handed to the agent, outside the app and without Next.
describe('Pages Router production replay', () => {
  let directory: string
  let port: string
  let version: string
  let regression: string
  let published = false
  let updatedReads = 0
  let confirmUpdate = false
  const server = createServer((req, res) => {
    if (req.url === `/_next/static/${version}/_buildManifest.js`) {
      res.end(`manifest ${version}`)
      return
    }
    if (
      req.url === '/__next_upgrade_unknown_locale__' &&
      regression.startsWith('error-')
    ) {
      res.statusCode = 404
      res.setHeader('Content-Type', 'text/html')
      const content =
        regression === 'error-blank' ? '' : '<h1>Missing book</h1>'
      res.end(
        `<html><head><title>Error</title></head><body>${content}<div hidden>Missing book</div><script>ignored</script></body></html>`
      )
      return
    }
    if (
      req.url === '/' &&
      req.headers['user-agent'] === 'facebookexternalhit/1.1'
    ) {
      res.statusCode = 404
      res.setHeader('Content-Type', 'text/html')
      res.end(
        regression === 'preview' ? '<body></body>' : '<body>Missing</body>'
      )
      return
    }
    if (req.url === '/library' || req.url === '/feature') {
      const preview = req.headers['user-agent'] === 'facebookexternalhit/1.1'
      res.statusCode = regression === 'sibling' ? 500 : 200
      res.setHeader('Content-Type', 'text/html')
      const shared = 's-maxage=30, stale-while-revalidate=90'
      const privatePolicy =
        'private, no-cache, no-store, max-age=0, must-revalidate'
      let policy = shared
      if (regression === 'human' || (preview && regression.startsWith('bot'))) {
        policy = privatePolicy
      } else if (preview && regression === 'once' && updatedReads++ === 0) {
        policy = privatePolicy
      } else if (regression === 'spacing') {
        policy = 's-maxage=30,stale-while-revalidate=90'
      } else if (regression === 'ttl') {
        policy = 's-maxage=31,stale-while-revalidate=90'
      }
      res.setHeader('Cache-Control', policy)
      const title =
        preview && regression === 'bot-head' ? 'Other' : 'Private fixture title'
      const text =
        (regression === 'cold' && updatedReads++ === 0) ||
        (preview && regression === 'bot-body')
          ? 'Wrong'
          : 'Winter issue'
      const extraMeta =
        preview && regression === 'bot-additive'
          ? '<meta name="twitter:card" content="summary_large_image"><meta name="twitter:title" content="Private fixture title">'
          : preview && regression === 'bot-noindex'
            ? '<meta name="robots" content="noindex">'
            : ''
      res.end(
        `<html><head><title>Private fixture title</title><meta property="og:title" content="${title}">${extraMeta}</head><body><main>${text}<span hidden>not visible</span></main></body></html>`
      )
      return
    }
    if (req.url === '/aso') {
      const preview = req.headers['user-agent'] === 'facebookexternalhit/1.1'
      res.setHeader('Content-Type', 'text/html')
      if (regression === 'aso-app') {
        res.setHeader(
          'Cache-Control',
          preview
            ? 'private, no-cache, no-store, max-age=0, must-revalidate'
            : 's-maxage=31536000'
        )
      } else if (regression === 'aso-private') {
        res.setHeader(
          'Cache-Control',
          'private, no-cache, no-store, max-age=0, must-revalidate'
        )
      } else if (regression === 'aso-custom') {
        res.setHeader('Cache-Control', 's-maxage=60')
      }
      res.end(
        '<html><head><title>Static</title></head><body><main>Hello static</main></body></html>'
      )
      return
    }
    if (req.url === '/ssr') {
      res.setHeader('Content-Type', 'text/html')
      res.setHeader(
        'Cache-Control',
        regression === 'ssr-cached'
          ? 's-maxage=31536000'
          : 'private, no-cache, no-store, max-age=0, must-revalidate'
      )
      if (regression === 'ssr-streamed') {
        res.end(
          '<html><head><title>SSR</title></head><body><main><h1>Orders</h1><!--$?--><template id="B:0"></template><p>Loading</p><!--/$--></main><div hidden id="S:0"><p>Order 42</p></div><script>$RC("B:0","S:0")</script></body></html>'
        )
      } else if (regression === 'ssr-streamed-wrong') {
        res.end(
          '<html><head><title>SSR</title></head><body><main><h1>Orders</h1><!--$?--><template id="B:0"></template><p>Loading</p><!--/$--></main><div hidden id="S:0"><p>Order 99</p></div><script>$RC("B:0","S:0")</script></body></html>'
        )
      } else if (regression === 'ssr-client-only') {
        res.end(
          '<html><head><title>SSR</title></head><body><main><h1>Orders</h1><p>Loading</p></main></body></html>'
        )
      } else {
        res.end(
          '<html><head><title>SSR</title></head><body><main><h1>Orders</h1><p>Order 42</p></main></body></html>'
        )
      }
      return
    }
    if (req.url === '/robots.txt/') {
      res.statusCode = 308
      res.setHeader('Location', '/robots.txt')
      res.end()
      return
    }
    if (req.url === '/robots.txt') {
      res.setHeader('Content-Type', 'text/plain; charset=utf-8')
      res.end('User-agent: *\nAllow: /\n')
      return
    }
    if (req.url === '/lost') {
      res.statusCode = 404
      res.setHeader('Content-Type', 'text/html')
      const title =
        regression === 'generic' ? 'Not found' : 'Back to the stacks'
      const href = regression === 'link' ? '/wrong' : '/recovery'
      res.end(
        `<html><head><title>${title}</title></head><body><main><h1>${title}</h1><a href="${href}">Home</a></main></body></html>`
      )
      return
    }
    if (req.url === '/book/unlisted' && regression !== 'opened') {
      res.statusCode = 404
    }
    if (req.url === '/book/%6Fne' && regression === 'raw-path') {
      res.statusCode = 404
    }
    if (req.url === '/FR' && regression === 'case') res.statusCode = 404
    if (req.url === '/new' || req.url === '/old') {
      const visible =
        (req.url === '/new') === (published && regression !== 'ignored')
      res.statusCode = visible ? 200 : 404
      res.setHeader('Content-Type', 'text/html')
      res.end(visible ? '<output>public title</output>' : 'not found')
      return
    }
    if (req.url === '/book' || req.url === '/other') {
      const updated =
        req.url === '/book'
          ? published &&
            regression !== 'missed' &&
            (regression !== 'delayed' || updatedReads++ > 0)
          : published && regression === 'broad'
      const revision =
        regression === 'unstable'
          ? String(++updatedReads)
          : updated
            ? 'edition-two'
            : 'edition-one'
      res.setHeader('Content-Type', 'text/html; charset=utf-8')
      res.end(
        `<main><output>${revision}</output><script>ignored</script></main><div hidden><output>hidden</output></div>`
      )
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
      `<html ${regression.startsWith('deploy-') ? `data-dpl-id="${regression}"` : ''} lang="${req.url === '/fr' && regression !== 'language' ? 'fr' : 'en'}">local content</html>`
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
    if (confirmUpdate) {
      child.stderr.on('data', () => {
        if (!child.stdin.writableEnded && output.includes('type ready')) {
          published = true
          child.stdin.end('ready\n')
        }
      })
    } else child.stdin.end()
    const [code] = await once(child, 'close')
    return { code, output }
  }
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'next-replay-'))
    regression = ''
    published = false
    updatedReads = 0
    confirmUpdate = false
    await mkdir(join(directory, 'server'))
    await cp(
      dirname(require.resolve('next/dist/compiled/node-html-parser')),
      join(directory, 'node-html-parser'),
      { recursive: true }
    )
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
    await save('prerender-manifest.json', {
      routes: {},
      dynamicRoutes: {},
      notFoundRoutes: [],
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

  async function setUpPair() {
    const inventory = JSON.parse(
      await readFile(join(directory, 'routes.json'), 'utf8')
    )
    await save('routes.json', {
      ...inventory,
      i18n: null,
      pages: [...inventory.pages, { route: '/list', file: 'pages/list.js' }],
    })
    await save('server/pages-manifest.json', {
      '/': 'pages/index.js',
      '/list': 'pages/list.js',
    })
    return { paths: { '/': ['/'], '/list': ['/list'] }, browser: [] }
  }

  async function buildPair(
    outcome: 'retained' | 'endpoint' | 'migrated' | 'blocked'
  ) {
    await build('new', true)
    if (outcome === 'retained' || outcome === 'blocked') {
      await save('server/pages-manifest.json', { '/list': 'pages/list.js' })
    } else {
      await save('app-path-routes-manifest.json', {
        '/page': '/',
        [outcome === 'endpoint' ? '/list/route' : '/list/page']: '/list',
      })
    }
    const home = { outcome: 'migrated', buildId: 'new', evidence: 'home' }
    await save('progress.json', { '/': home, '/list': { ...home, outcome } })
  }

  it.each(['retained', 'endpoint'] as const)(
    'cannot reclassify requested UI as %s after capturing a baseline',
    async (outcome) => {
      const plan = await setUpPair()
      await save('requests.json', plan)
      expect((await run('--baseline', port)).code).toBe(0)
      await buildPair(outcome)
      const result = await run('--verify', port)
      expect(result.code).toBe(1)
      expect(JSON.parse(result.output)).toMatchObject({
        changes: [],
        scopeChanges: ['/list'],
      })
      await save('requests.json', { ...plan, exceptions: { '/list': outcome } })
      expect(await run('--verify', port)).toMatchObject({
        code: 1,
        output: expect.stringContaining('does not match'),
      })
    }
  )

  it.each(['retained', 'endpoint'] as const)(
    'honors a predeclared %s exception but not an unplanned move',
    async (outcome) => {
      const plan = await setUpPair()
      await save('requests.json', { ...plan, exceptions: { '/list': outcome } })
      expect((await run('--baseline', port)).code).toBe(0)
      await buildPair(outcome)
      const scoped = await run('--verify', port)
      expect(scoped.code).toBe(0)
      expect(JSON.parse(scoped.output)).toMatchObject({
        scopeVerified: true,
        fullMigration: false,
      })
      await buildPair('migrated')
      const result = await run('--verify', port)
      expect(result.code).toBe(1)
      expect(JSON.parse(result.output).scopeChanges).toEqual(['/list'])
    }
  )

  it('detects a split journey even when direct responses and planned ownership match', async () => {
    const plan = await setUpPair()
    const sameRouter = [['/', '/list']]
    await save('requests.json', {
      ...plan,
      sameRouter,
      exceptions: { '/list': 'retained' },
    })
    expect((await run('--baseline', port)).code).toBe(0)
    await buildPair('retained')
    const result = await run('--verify', port)
    expect(result.code).toBe(1)
    expect(JSON.parse(result.output)).toMatchObject({
      changes: [],
      scopeChanges: [],
      splitGroups: sameRouter,
    })
  })

  it('validates the scope and keeps a connected group together', async () => {
    const plan = await setUpPair()
    for (const invalid of [
      { exceptions: [] },
      { exceptions: null },
      { exceptions: { '/other': 'retained' } },
      { exceptions: { '/list': 'blocked' } },
      { sameRouter: '/' },
      { sameRouter: [['/']] },
      { sameRouter: [['/', '/']] },
      { sameRouter: [['/', '/other']] },
      { sameRouter: [['/', '/list']], exceptions: { '/': 'endpoint' } },
    ]) {
      await save('requests.json', { ...plan, ...invalid })
      expect((await run('--baseline', port)).code).toBe(1)
    }
    await save('requests.json', { ...plan, sameRouter: [['/', '/list']] })
    expect((await run('--baseline', port)).code).toBe(0)
    await buildPair('blocked')
    const result = await run('--verify', port)
    expect(result.code).toBe(1)
    expect(JSON.parse(result.output)).toMatchObject({
      changes: [],
      unverified: ['/list'],
      splitGroups: [['/', '/list']],
    })
    await buildPair('migrated')
    expect((await run('--verify', port)).code).toBe(0)
  })

  it('requires a reviewed 404 for custom Pages errors and detects lost text or recovery links', async () => {
    const inv = JSON.parse(
      await readFile(join(directory, 'routes.json'), 'utf8')
    )
    await save('routes.json', {
      ...inv,
      special: [{ route: '/404', file: 'pages/404.js' }],
    })
    const plan = { paths: { '/': ['/'] }, browser: [] }
    for (const notFoundPath of [undefined, '//example.org', '/']) {
      await save('requests.json', { ...plan, notFoundPath })
      expect((await run('--baseline', port)).code).toBe(1)
    }
    await save('requests.json', { ...plan, notFoundPath: '/lost' })
    expect((await run('--baseline', port)).code).toBe(0)
    const saved = await readFile(join(directory, 'baseline.json'), 'utf8')
    expect(saved).not.toContain('Back to the stacks')
    expect(saved).not.toContain('/recovery')
    await build('new', true)
    expect((await run('--verify', port)).code).toBe(0)
    for (const failure of ['generic', 'link']) {
      regression = failure
      const result = await run('--verify', port)
      expect(result.code).toBe(1)
      expect(JSON.parse(result.output).changes).toEqual(
        ['first', 'repeat'].map((visit) => ({
          sample: expect.stringContaining('/lost ' + visit),
          fields: ['notFoundUI'],
        }))
      )
    }
  })

  it('requires every UI route to move, including a renamed Pages fallback', async () => {
    expect((await run('--baseline', port)).code).toBe(0)
    await build('new', true)
    await save('required-server-files.json', {
      config: { cacheComponents: true, i18n: { locales: ['en', 'fr'] } },
    })
    const special = {
      '/en/404': 'pages/404.html',
      '/fr/500': 'pages/500.html',
      '/_app': 'pages/_app.js',
    }
    await save('server/pages-manifest.json', special)
    const complete = await run('--verify', port)
    expect(complete.code).toBe(0)
    expect(JSON.parse(complete.output)).toMatchObject({
      scopeVerified: true,
      fullMigration: true,
    })
    await save('server/pages-manifest.json', {
      ...special,
      '/internal-old': 'pages/internal-old.js',
    })
    const leftover = await run('--verify', port)
    expect(leftover.code).toBe(1)
    expect(JSON.parse(leftover.output)).toMatchObject({
      scopeVerified: false,
      fullMigration: false,
      unexpectedPages: ['/internal-old'],
    })
  })

  it('flags new empty dynamic shells, not existing shells or blocking static paths', async () => {
    const empty = { response: 'empty', compute: 'dynamic', routeType: 'page' }
    const existing = {
      '/sibling': empty,
      '/book/2': { ...empty, srcRoute: '/book/[id]' },
    }
    await save('prerender-manifest.json', {
      routes: existing,
      dynamicRoutes: {},
    })
    expect((await run('--baseline', port)).code).toBe(0)
    await build('new', true)
    const dynamicRoutes = {
      '/book/[id]': { ...empty, compute: 'static' },
      '/writer/[id]': { ...empty, compute: 'blocking' },
    }
    await save('prerender-manifest.json', {
      routes: { ...existing, '/': { ...empty, response: 'initial' } },
      dynamicRoutes,
    })
    expect((await run('--verify', port)).code).toBe(0)
    await save('prerender-manifest.json', {
      routes: {
        ...existing,
        '/': empty,
        '/book/1': { ...empty, srcRoute: '/book/[id]' },
        '/api': { ...empty, routeType: 'route' },
      },
      dynamicRoutes: { ...dynamicRoutes, '/book/[id]': empty },
    })
    const result = await run('--verify', port)
    expect(result.code).toBe(1)
    expect(JSON.parse(result.output).newEmptyShells).toEqual([
      '/',
      '/book/[id]',
    ])
  })

  it('distinguishes a blank HTML 404 from a real error page even without a browser', async () => {
    regression = 'error-original'
    expect((await run('--baseline', port)).code).toBe(0)
    await build('new', true)
    expect((await run('--verify', port)).code).toBe(0)
    regression = 'error-blank'
    const result = await run('--verify', port)
    expect(result.code).toBe(1)
    expect(JSON.parse(result.output).changes).toEqual(
      ['first', 'repeat'].map((visit) => ({
        sample: expect.stringContaining(
          `/__next_upgrade_unknown_locale__ ${visit}`
        ),
        fields: ['has404Text'],
      }))
    )
  })

  it('checks an HTML-limited preview only for explicitly reviewed paths', async () => {
    const plan = { paths: { '/': ['/'] }, browser: [] }
    for (const previewPaths of ['/', ['/not-reviewed']]) {
      await save('requests.json', { ...plan, previewPaths })
      expect(await run('--baseline', port)).toMatchObject({
        code: 1,
        output: expect.stringContaining('previewPaths'),
      })
    }
    await save('requests.json', { ...plan, previewPaths: ['/'] })
    expect((await run('--baseline', port)).code).toBe(0)
    await build('new', true)
    expect((await run('--verify', port)).code).toBe(0)
    regression = 'preview'
    expect(await run('--verify', port)).toMatchObject({
      code: 1,
      output: expect.stringMatching(/preview \/ first[\s\S]*has404Text/),
    })
  })

  it('checks explicitly listed App siblings as well as migrated Pages routes', async () => {
    const inventory = JSON.parse(
      await readFile(join(directory, 'routes.json'), 'utf8')
    )
    await save('routes.json', {
      ...inventory,
      appPages: ['/library'],
      i18n: null,
    })
    const sibling = { '/library/page': '/library' }
    await save('app-path-routes-manifest.json', sibling)
    await save('requests.json', {
      paths: { '/': ['/'], '/library': ['/library'] },
      browser: [],
    })
    expect((await run('--baseline', port)).code).toBe(0)
    await build('new', true)
    await save('app-path-routes-manifest.json', { ...sibling, '/page': '/' })
    expect((await run('--verify', port)).code).toBe(0)
    regression = 'sibling'
    expect(await run('--verify', port)).toMatchObject({
      code: 1,
      output: expect.stringContaining('Server error for /library'),
    })
  })

  it('rejects unrecognized path keys instead of silently skipping a planned check', async () => {
    await save('requests.json', {
      paths: { '/': ['/'], '/api/unknown': ['/api/unknown'] },
      browser: [],
    })
    expect(await run('--baseline', port)).toMatchObject({
      code: 1,
      output: expect.stringContaining('Unknown UI route'),
    })
  })

  it('separates preview-only cache review from content, TTL and ordinary cache failures', async () => {
    const inventory = JSON.parse(
      await readFile(join(directory, 'routes.json'), 'utf8')
    )
    await save('routes.json', {
      ...inventory,
      pages: [{ route: '/feature', file: 'pages/feature.js' }],
      i18n: null,
    })
    await save('server/pages-manifest.json', { '/feature': 'pages/feature.js' })
    await save('requests.json', {
      paths: { '/feature': ['/feature'] },
      previewPaths: ['/feature'],
      browser: [],
    })
    expect((await run('--baseline', port)).code).toBe(0)
    const saved = await readFile(join(directory, 'baseline.json'), 'utf8')
    expect(saved).not.toContain('Winter issue')
    expect(saved).not.toContain('Private fixture title')
    await build('new', true)
    await save('app-path-routes-manifest.json', { '/feature/page': '/feature' })
    await save('progress.json', {
      '/feature': {
        outcome: 'migrated',
        buildId: 'new',
        evidence: 'verified UI',
      },
    })
    regression = 'spacing'
    expect((await run('--verify', port)).code).toBe(0)
    for (const [failure, field] of [
      ['cold', 'initialText'],
      ['ttl', 'cacheControl'],
      ['human', 'cacheControl'],
      ['bot-head', 'previewMetadata'],
      ['bot-noindex', 'previewMetadata'],
      ['bot-body', 'initialText'],
      ['once', 'cacheControl'],
    ]) {
      regression = failure
      updatedReads = 0
      const { code, output } = await run('--verify', port)
      expect(code).toBe(1)
      const result = JSON.parse(output)
      expect(result.previewCacheOnly).toBe(false)
      expect(result.fullMigration).toBe(false)
      expect(result.changes).toContainEqual(
        expect.objectContaining({ fields: expect.arrayContaining([field]) })
      )
      if (failure === 'cold') expect(result.changes).toHaveLength(1)
    }
    for (const allowed of ['bot', 'bot-additive']) {
      regression = allowed
      updatedReads = 0
      const { code, output } = await run('--verify', port)
      expect(code).toBe(0)
      const result = JSON.parse(output)
      expect(result.scopeVerified).toBe(true)
      expect(result.fullMigration).toBe(true)
      expect(result.previewCacheOnly).toBe(true)
      expect(result.frameworkChanges.previewCacheBypass).toEqual(['/feature'])
      expect(result.frameworkChanges.additiveMetadata).toEqual(
        allowed === 'bot-additive' ? ['/feature'] : []
      )
      expect(result.changes).toEqual([])
    }
  })

  it('reports automatic static cache upgrades and streamed PPR SSR while rejecting regressions', async () => {
    const inventory = JSON.parse(
      await readFile(join(directory, 'routes.json'), 'utf8')
    )
    await save('routes.json', {
      ...inventory,
      pages: [
        { route: '/aso', file: 'pages/aso.js' },
        { route: '/ssr', file: 'pages/ssr.js' },
        { route: '/robots.txt', file: 'pages/robots.txt.js' },
      ],
      i18n: null,
    })
    await save('server/pages-manifest.json', {
      '/aso': 'pages/aso.html',
      '/ssr': 'pages/ssr.js',
      '/robots.txt': 'pages/robots.txt.js',
    })
    await save('requests.json', {
      paths: {
        '/aso': ['/aso'],
        '/ssr': ['/ssr'],
        '/robots.txt': ['/robots.txt'],
      },
      previewPaths: ['/aso'],
      exceptions: { '/robots.txt': 'endpoint' },
      browser: [],
    })
    expect((await run('--baseline', port)).code).toBe(0)
    await build('new', true)
    await save('app-path-routes-manifest.json', {
      '/aso/page': '/aso',
      '/ssr/page': '/ssr',
      '/robots.txt/route': '/robots.txt',
    })
    await save('progress.json', {
      '/aso': { outcome: 'migrated', buildId: 'new', evidence: 'static UI' },
      '/ssr': { outcome: 'migrated', buildId: 'new', evidence: 'streamed SSR' },
      '/robots.txt': {
        outcome: 'endpoint',
        buildId: 'new',
        evidence: 'route handler',
      },
    })
    regression = 'aso-app'
    const ok = await run('--verify', port)
    expect(ok.code).toBe(0)
    expect(JSON.parse(ok.output)).toMatchObject({
      scopeVerified: true,
      fullMigration: true,
      frameworkChanges: {
        staticCacheHeaders: ['/aso'],
        previewCacheBypass: ['/aso'],
      },
      changes: [],
    })
    for (const bad of ['aso-private', 'aso-custom']) {
      regression = bad
      expect((await run('--verify', port)).code).toBe(1)
    }
    regression = 'ssr-streamed'
    expect((await run('--verify', port)).code).toBe(0)
    for (const badSsr of [
      'ssr-streamed-wrong',
      'ssr-client-only',
      'ssr-cached',
    ]) {
      regression = badSsr
      expect((await run('--verify', port)).code).toBe(1)
    }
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

  it('catches locale aliases even when the canonical URLs work', async () => {
    expect((await run('--baseline', port)).code).toBe(0)
    await build('new', true)
    regression = 'case'
    expect(await run('--verify', port)).toMatchObject({
      code: 1,
      output: expect.stringContaining('/FR first'),
    })
  })

  it('distinguishes deployments sharing a build ID and client manifest', async () => {
    const config = (deploymentId: string) =>
      save('required-server-files.json', {
        config: { cacheComponents: true, deploymentId },
      })
    expect((await run('--baseline', port)).code).toBe(0)
    await build('new', true)
    await config('deploy-current')
    regression = 'deploy-current'
    expect((await run('--verify', port)).code).toBe(0)
    regression = 'deploy-previous'
    expect(await run('--verify', port)).toMatchObject({
      code: 1,
      output: expect.stringContaining('deployment ID'),
    })
    regression = ''
    expect((await run('--verify', port)).code).toBe(1)
  })

  it('keeps standalone output and explicit prefetch settings independent of the route tree', async () => {
    await save('required-server-files.json', {
      config: {
        cacheComponents: false,
        output: 'standalone',
        partialPrefetching: false,
        assetPrefix: '/assets',
      },
    })
    expect((await run('--baseline', port)).code).toBe(0)
    await build('new', true)
    await save('required-server-files.json', {
      config: { cacheComponents: true, partialPrefetching: true },
    })
    const result = await run('--verify', port)
    expect(result.code).toBe(1)
    expect(JSON.parse(result.output).configChanges).toEqual(
      expect.arrayContaining(['output', 'partialPrefetching', 'assetPrefix'])
    )
  })

  it('requires a real unlisted 404 for closed paths, not a query or slash variant of a listed path', async () => {
    const inv = JSON.parse(
      await readFile(join(directory, 'routes.json'), 'utf8')
    )
    const route = '/book/[id]'
    await save('routes.json', {
      ...inv,
      pages: [{ route, file: 'pages/book/[id].tsx' }],
      i18n: null,
    })
    await save('routes-manifest.json', {
      staticRoutes: [],
      dynamicRoutes: [{ page: route, regex: '^/book/[^/]+$' }],
    })
    await save('server/pages-manifest.json', { [route]: 'pages/book/[id].js' })
    await save('prerender-manifest.json', {
      routes: { '/book/one': { srcRoute: route } },
      dynamicRoutes: { [route]: { fallback: false } },
    })
    const paths = (samples: string[]) =>
      save('requests.json', { paths: { [route]: samples }, browser: [] })
    await paths(['/book/one', '/book/%6Fne', '/book/one?filter=two'])
    expect(await run('--baseline', port)).toMatchObject({
      code: 1,
      output: expect.stringContaining('unlisted'),
    })
    await paths(['/book/one', '/book/%6Fne', '/book/unlisted'])
    expect((await run('--baseline', port)).code).toBe(0)
    await build('new', true)
    await save('app-path-routes-manifest.json', { [route + '/page']: route })
    await save('progress.json', {
      [route]: {
        buildId: 'new',
        outcome: 'migrated',
        evidence: 'checked both paths',
      },
    })
    expect((await run('--verify', port)).code).toBe(0)
    // A rewrite matching the raw ID can reject an encoded form of a listed path.
    regression = 'raw-path'
    expect(await run('--verify', port)).toMatchObject({
      code: 1,
      output: expect.stringContaining('200 -> 404'),
    })
    regression = 'opened'
    expect(await run('--verify', port)).toMatchObject({
      code: 1,
      output: expect.stringContaining('404 -> 200'),
    })
  })

  it('accepts encoded samples for static file names with non-ASCII characters and spaces', async () => {
    const inv = JSON.parse(
      await readFile(join(directory, 'routes.json'), 'utf8')
    )
    await save('routes.json', {
      ...inv,
      pages: [{ route: '/café hall', file: 'pages/café hall.js' }],
      i18n: null,
    })
    await save('server/pages-manifest.json', {
      '/café hall': 'pages/café hall.js',
    })
    await save('requests.json', {
      paths: { '/café hall': ['/caf%C3%A9%20hall'] },
      browser: [],
    })
    expect((await run('--baseline', port)).code).toBe(0)
  })

  it('compares the first and settled revision and detects invalidation of an unrelated page', async () => {
    await save('requests.json', {
      paths: { '/': ['/'] },
      browser: [],
      freshness: {
        settleMs: 10,
        targets: [
          { path: '/book', selector: 'output', expect: 'changed' },
          { path: '/other', selector: 'output', expect: 'unchanged' },
        ],
      },
    })
    expect((await run('--baseline', port)).code).toBe(1)
    confirmUpdate = true
    regression = 'unstable'
    expect(await run('--baseline', port)).toMatchObject({
      code: 1,
      output: expect.stringContaining('changed before the update'),
    })
    regression = 'missed'
    expect(await run('--baseline', port)).toMatchObject({
      code: 1,
      output: expect.stringContaining('did not change'),
    })
    published = false
    regression = ''
    expect(await run('--baseline', port)).toMatchObject({
      code: 0,
      output: expect.stringContaining('"freshnessChecks": 8'),
    })
    const baseline = await readFile(join(directory, 'baseline.json'), 'utf8')
    expect(baseline).not.toContain('edition-one')
    expect(baseline).not.toContain('edition-two')
    await build('new', true)
    expect(await run('--verify', port)).toMatchObject({
      code: 1,
      output: expect.stringContaining('restore the same starting data'),
    })
    for (const [failure, expected] of [
      ['', []],
      ['missed', ['#1 first', '#1 settled']],
      ['delayed', ['#1 first']],
      ['broad', ['#2 first', '#2 settled']],
    ] as const) {
      regression = failure
      published = false
      updatedReads = 0
      const { code, output } = await run('--verify', port)
      expect(code).toBe(failure ? 1 : 0)
      const result = JSON.parse(output.slice(output.indexOf('{')))
      expect(result.changes).toEqual(
        expected.map((sample) => ({
          sample: `freshness ${sample}`,
          fields: ['revision'],
        }))
      )
    }
  })

  it('catches a missing page that stays cached after publication and a deletion that stays visible', async () => {
    await save('requests.json', {
      paths: { '/': ['/'] },
      browser: [],
      freshness: {
        settleMs: 10,
        targets: [
          { path: '/new', selector: 'output', expect: 'published' },
          { path: '/old', selector: 'output', expect: 'deleted' },
        ],
      },
    })
    confirmUpdate = true
    expect((await run('--baseline', port)).code).toBe(0)
    await build('new', true)
    published = false
    regression = 'ignored'
    const result = await run('--verify', port)
    expect(result.code).toBe(1)
    expect(result.output).toContain('200 -> 404')
    expect(result.output).toContain('404 -> 200')
  })

  it('does not silently skip an invalid update plan', async () => {
    const target = { path: '/book', selector: 'output', expect: 'changed' }
    const freshness = { settleMs: 20, targets: [target] }
    for (const invalid of [
      { freshnes: freshness },
      { freshness: { ...freshness, targets: [] } },
      { freshness: { ...freshness, targets: [target, target] } },
      {
        freshness: {
          ...freshness,
          targets: [{ ...target, expect: 'unchanged' }],
        },
      },
      {
        freshness: {
          ...freshness,
          targets: [{ ...target, path: '//example.org' }],
        },
      },
      { freshness: { ...freshness, targets: [{ ...target, method: 'POST' }] } },
      { freshness: { ...freshness, settleMs: -1 } },
    ]) {
      await save('requests.json', {
        paths: { '/': ['/'] },
        browser: [],
        ...invalid,
      })
      const { code, output } = await run('--baseline', port)
      expect(code).toBe(1)
      expect(output).not.toContain('type ready')
      expect(output).not.toContain('Cannot find module')
    }
  })

  it('rejects unsupported browser actions before capturing a baseline', async () => {
    const item = { path: '/', selector: 'main' }
    for (const invalid of [
      { step: [] },
      { steps: [{ action: 'submit', selector: 'main' }] },
      { steps: [{ click: 'button', action: 'reload', selector: 'main' }] },
      { steps: [{ click: 'button', selector: ' ' }] },
      { locale: 'not a locale' },
      { hydratedSelector: ' ' },
      { hydratedSelector: 1 },
      { selector: null },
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
