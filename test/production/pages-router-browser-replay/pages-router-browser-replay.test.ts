import { execFile } from 'child_process'
import { once } from 'events'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'fs/promises'
import { createServer } from 'http'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import { promisify } from 'util'

// This exercises the local, copied CLI checker, not a deployed application.
it('distinguishes a working page from a broken interaction with identical initial HTML', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'next-upgrade-browser-'))
  const checker = join(dir, 'check-pages-router.cjs')
  const save = (file: string, value: object) =>
    writeFile(join(dir, file), JSON.stringify(value))
  let changedStatus = false
  let changedLink = false
  let changedHead = false
  let changedResult = false
  let broken = false
  let attemptedWrite = false
  let redirectPost = false
  let buildId = 'original'
  let writes = 0
  let readOnlyPosts = 0
  let localAssetHits = 0
  const server = createServer((req, res) => {
    if (req.url === '/_next/static/runtime.js') {
      localAssetHits++
      res.setHeader('Content-Type', 'application/javascript')
      res.end(
        `document.querySelector('main').setAttribute('data-asset', 'loaded');`
      )
      return
    }
    if (req.url === '/api/search' && req.method === 'POST') {
      readOnlyPosts++
      if (redirectPost) {
        res.statusCode = 307
        res.setHeader('Location', '/save')
        res.end()
        return
      }
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ items: ['Reading list'] }))
      return
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') writes++
    if (req.url?.startsWith('/_next/static/')) {
      res.end(buildId)
      return
    }
    if (changedStatus && req.headers['user-agent']?.includes('Chrome'))
      res.statusCode = 404
    res.setHeader('Content-Type', 'text/html')
    const french = req.headers['accept-language']?.startsWith('fr')
    res.end(`<title>${changedHead ? 'Lost' : 'Saved titles'}</title>
      <meta name="description" content="${changedHead ? 'Empty' : 'My books'}">
      <link rel="canonical" href="/${changedHead ? 'other' : 'shelf'}">
      <script src="https://cdn.example.invalid/widget.js"></script>
      <main><h1><a href="/${changedLink ? 'wrong' : 'library'}">${french ? 'Favoris' : 'Favorites'}</a></h1><button>Choose</button><input type="checkbox" /></main>
      <script src="https://cdn.example.invalid/assets/_next/static/runtime.js"></script>
      <script>
        fetch('/api/search', { method: 'POST', body: '{}' }).catch(() => {});
        if (${buildId !== 'original'}) {
          document.querySelector('main').insertAdjacentHTML('beforeend', '<section style="display:none"><input checked type="checkbox"></section>');
        }
        const result = document.createElement('output');
        result.textContent = ${changedResult} ? 'Wrong list' : 'Reading list';
        document.querySelector('main').append(result);
        document.querySelector('button').onclick = async () => {
          if (${attemptedWrite}) await fetch('/save', {method:'POST'}).catch(() => {});
          document.querySelector('input').checked = ${!broken};
          history.pushState(null, '', ${broken ? "'?item=a'" : "'?item=a&item=b#list'"});
          document.querySelector('main').id = 'ready';
        }
      </script>`)
  })
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('No port')
    const run = (mode: string) =>
      promisify(execFile)(
        process.execPath,
        [checker, mode, String(address.port), dir],
        { cwd: dirname(require.resolve('next/package.json')) }
      )
    await copyFile(
      require.resolve('next/dist/lib/upgrade/check-pages-router'),
      checker
    )
    await copyFile(
      require.resolve('next/dist/lib/upgrade/replay-pages-router'),
      join(dir, 'replay-pages-router.js')
    )
    await mkdir(join(dir, 'server'))
    await save('prerender-manifest.json', { routes: {}, dynamicRoutes: {} })
    await save('routes.json', {
      pages: [{ route: '/', file: 'pages/index.js' }],
      api: [],
      appPages: [],
      appHandlers: [],
      basePath: '',
      cacheComponents: false,
      i18n: null,
    })
    await save('requests.json', {
      paths: { '/': ['/'] },
      allowReadOnlyPosts: ['/api/search'],
      browser: [
        {
          path: '/',
          selector: 'h1',
          hydratedSelector: 'main[data-asset="loaded"] output',
          locale: 'fr-FR',
          steps: [
            { click: 'button', selector: 'main#ready' },
            { action: 'back', selector: 'main' },
            { action: 'forward', selector: 'main' },
            { action: 'reload', selector: 'h1' },
          ],
        },
      ],
    })
    await save('progress.json', {
      '/': {
        outcome: 'migrated',
        evidence: 'checked favorites',
        buildId: 'candidate',
      },
    })
    async function build(id: string, cacheComponents: boolean) {
      buildId = id
      await writeFile(join(dir, 'BUILD_ID'), id)
      await mkdir(join(dir, 'static', id), { recursive: true })
      await writeFile(join(dir, 'static', id, '_buildManifest.js'), id)
      await save('required-server-files.json', {
        config: {
          cacheComponents,
          assetPrefix: 'https://cdn.example.invalid/assets',
        },
      })
      await save(
        'server/pages-manifest.json',
        cacheComponents ? {} : { '/': 'pages/index.js' }
      )
      if (cacheComponents)
        await save('app-path-routes-manifest.json', { '/page': '/' })
    }
    await build('original', false)
    const baseline = await run('--baseline')
    expect(JSON.parse(baseline.stdout)).toMatchObject({
      browserChecks: 2,
      interactionChecks: 4,
    })
    const saved = await readFile(join(dir, 'baseline.json'), 'utf8')
    for (const value of ['Favoris', 'Saved titles', 'My books', '/shelf']) {
      expect(saved).not.toContain(value)
    }
    await build('candidate', true)
    expect(JSON.parse((await run('--verify')).stdout).changes).toEqual([])
    changedStatus = true
    await expect(run('--verify')).rejects.toMatchObject({
      code: 1,
      stdout: expect.stringContaining('200 -> 404'),
    })
    changedStatus = false
    changedLink = true
    await expect(run('--verify')).rejects.toMatchObject({
      code: 1,
      stdout: expect.stringContaining('links'),
    })
    changedLink = false
    changedHead = true
    await expect(run('--verify')).rejects.toMatchObject({
      code: 1,
      stdout: expect.stringMatching(
        /"title"[\s\S]*"description"[\s\S]*"canonical"/
      ),
    })
    changedHead = false
    // The heading is identical, but the content loaded with JavaScript differs.
    changedResult = true
    await expect(run('--verify')).rejects.toMatchObject({
      code: 1,
      stdout: expect.stringMatching(/browser #1 JS on[\s\S]*text/),
    })
    changedResult = false
    broken = true
    await expect(run('--verify')).rejects.toMatchObject({
      code: 1,
      stdout: expect.stringMatching(/step 1[\s\S]*controls[\s\S]*path/),
    })
    broken = false
    attemptedWrite = true
    await expect(run('--verify')).rejects.toMatchObject({
      code: 1,
      stdout: expect.stringContaining('blockedWrites'),
    })
    attemptedWrite = false
    redirectPost = true
    await expect(run('--verify')).rejects.toMatchObject({
      code: 1,
      stdout: expect.stringContaining('blockedWrites'),
    })
    expect(writes).toBe(0)
    expect(readOnlyPosts).toBeGreaterThan(0)
    expect(localAssetHits).toBeGreaterThan(0)
  } finally {
    server.close()
    await rm(dir, { recursive: true, force: true })
  }
}, 60000)
