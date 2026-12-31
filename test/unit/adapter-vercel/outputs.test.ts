import fs from 'node:fs/promises'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import type { AdapterOutput } from 'next'
import { AdapterOutputType } from 'next/constants'
import {
  type FuncOutputs,
  getSourceFilePathFromPage,
  handleNodeOutputs,
  handlePrerenderOutputs,
  handleStaticOutputs,
} from '../../../packages/adapter-vercel/src/outputs'

const adapterRequire = createRequire(
  path.resolve(__dirname, '../../../packages/adapter-vercel/package.json')
)
const fse = adapterRequire('fs-extra') as typeof import('fs-extra')

const stubbedEnvs = new Map<string, string | undefined>()

function stubEnv(key: string, value: string | undefined) {
  if (!stubbedEnvs.has(key)) {
    stubbedEnvs.set(key, process.env[key])
  }
  if (value === undefined) {
    delete process.env[key]
  } else {
    process.env[key] = value
  }
}

function unstubAllEnvs() {
  for (const [key, original] of stubbedEnvs) {
    if (original === undefined) {
      delete process.env[key]
    } else {
      process.env[key] = original
    }
  }
  stubbedEnvs.clear()
}

describe('getSourceFilePathFromPage', () => {
  let projectDir: string

  beforeEach(async () => {
    projectDir = await fs.mkdtemp(path.join(os.tmpdir(), 'adapter-source-'))
  })

  afterEach(async () => {
    await fs.rm(projectDir, { recursive: true, force: true })
  })

  it('treats a generated route below a metadata file as unresolved', async () => {
    await fs.mkdir(path.join(projectDir, 'app'))
    await fs.writeFile(path.join(projectDir, 'app', 'favicon.ico'), '')

    await expect(
      getSourceFilePathFromPage({
        workPath: projectDir,
        page: '/favicon.ico/route',
        usesSrcDir: false,
      })
    ).resolves.toBe('')
  })

  it('still resolves an App Router directory entry', async () => {
    const source = path.join('app', 'example', 'route.js')
    await fs.mkdir(path.dirname(path.join(projectDir, source)), {
      recursive: true,
    })
    await fs.writeFile(path.join(projectDir, source), '')

    await expect(
      getSourceFilePathFromPage({
        workPath: projectDir,
        page: '/example',
        usesSrcDir: false,
        allowExtensionless: false,
      })
    ).resolves.toBe(source)
  })

  it('propagates unexpected directory lookup errors', async () => {
    const error = Object.assign(new Error('permission denied'), {
      code: 'EACCES',
    })
    const lstat = jest.spyOn(fse, 'lstatSync').mockImplementationOnce(() => {
      throw error
    })

    try {
      await expect(
        getSourceFilePathFromPage({
          workPath: projectDir,
          page: '/example',
          usesSrcDir: false,
        })
      ).rejects.toBe(error)
    } finally {
      lstat.mockRestore()
    }
  })
})

describe('handleNodeOutputs automatic fetch instrumentation', () => {
  let projectDir: string
  let distDir: string

  beforeEach(async () => {
    projectDir = await fs.mkdtemp(path.join(os.tmpdir(), 'adapter-node-'))
    distDir = path.join(projectDir, '.next')
    await fs.mkdir(distDir)
    await fs.writeFile(
      path.join(projectDir, 'package.json'),
      JSON.stringify({ engines: { node: '22.x' } })
    )
    await fs.writeFile(path.join(distDir, 'routes-manifest.json'), '{}')
  })

  afterEach(async () => {
    unstubAllEnvs()
    await fs.rm(projectDir, { recursive: true, force: true })
  })

  it.each([
    AdapterOutputType.PAGES,
    AdapterOutputType.APP_ROUTE,
    AdapterOutputType.MIDDLEWARE,
  ] as const)('serializes the current build flag for %s', async (type) => {
    const isMiddleware = type === AdapterOutputType.MIDDLEWARE
    const output = {
      id: 'node-output',
      type,
      pathname: '/example',
      sourcePage: isMiddleware ? 'middleware' : '/example',
      filePath: path.join(distDir, 'example.js'),
      runtime: 'nodejs',
      assets: {},
      assetsHashes: {},
      config: {},
    } satisfies FuncOutputs[number]

    for (const [value, expected] of [
      ['1', true],
      [undefined, false],
      ['', false],
      ['0', false],
      ['true', false],
      ['1', true],
    ] as const) {
      stubEnv('VERCEL_TRACING_DISABLE_AUTOMATIC_FETCH_INSTRUMENTATION', value)
      const vercelOutputDir = await fs.mkdtemp(path.join(projectDir, 'output-'))

      await handleNodeOutputs([output], {
        config: {},
        distDir,
        repoRoot: projectDir,
        projectDir,
        nextVersion: '16.3.0-canary.96',
        isMiddleware,
        prerenderFallbackFalseMap: {},
        vercelOutputDir,
      })

      const config = JSON.parse(
        await fs.readFile(
          path.join(vercelOutputDir, 'functions/example.func/.vc-config.json'),
          'utf8'
        )
      )
      expect({
        flag: value,
        disabled: config.shouldDisableAutomaticFetchInstrumentation,
      }).toEqual({
        flag: value,
        disabled: expected,
      })
      expect(config.launcherType).toBe('Nodejs')
      expect(config.useWebApi).toBe(isMiddleware)
    }
  })

  it('disables automatic fetch instrumentation when default tracing was injected', async () => {
    stubEnv('VERCEL_TRACING_DISABLE_AUTOMATIC_FETCH_INSTRUMENTATION', '')
    const output = {
      id: 'node-output',
      type: AdapterOutputType.APP_ROUTE,
      pathname: '/example',
      sourcePage: '/example',
      filePath: path.join(distDir, 'example.js'),
      runtime: 'nodejs',
      assets: {},
      assetsHashes: {},
      config: {},
    } satisfies FuncOutputs[number]

    for (const injected of [true, false]) {
      const vercelOutputDir = await fs.mkdtemp(path.join(projectDir, 'output-'))
      await handleNodeOutputs([output], {
        config: {},
        distDir,
        repoRoot: projectDir,
        projectDir,
        nextVersion: '16.5.0',
        prerenderFallbackFalseMap: {},
        vercelOutputDir,
        disableAutomaticFetchInstrumentation: injected,
      })
      const config = JSON.parse(
        await fs.readFile(
          path.join(vercelOutputDir, 'functions/example.func/.vc-config.json'),
          'utf8'
        )
      )
      expect(config.shouldDisableAutomaticFetchInstrumentation).toBe(injected)
    }
  })
})

describe('handleNodeOutputs project env files', () => {
  let repoRoot: string

  beforeEach(async () => {
    // Resolve symlinks (macOS /var -> /private/var) so paths returned by
    // require.resolve share the repo root's prefix.
    repoRoot = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'adapter-monorepo-'))
    )
  })

  afterEach(async () => {
    await fs.rm(repoRoot, { recursive: true, force: true })
  })

  it('hashes every env file under the key it has in the file map', async () => {
    const projectDir = path.join(repoRoot, 'apps/web')
    const distDir = path.join(projectDir, '.next')
    await fs.mkdir(distDir, { recursive: true })
    await fs.writeFile(
      path.join(projectDir, 'package.json'),
      JSON.stringify({ engines: { node: '22.x' } })
    )
    await fs.writeFile(path.join(projectDir, '.env'), 'FOO=bar\n')
    await fs.writeFile(path.join(distDir, 'routes-manifest.json'), '{}')

    // Hoisted `next` and `@next/env`, as a pnpm or npm workspace installs them.
    const nodeModules = path.join(repoRoot, 'node_modules')
    await fs.mkdir(path.join(nodeModules, 'next'), { recursive: true })
    await fs.writeFile(
      path.join(nodeModules, 'next/package.json'),
      JSON.stringify({ name: 'next', version: '16.3.0' })
    )
    await fs.mkdir(path.join(nodeModules, '@next/env'), { recursive: true })
    await fs.writeFile(
      path.join(nodeModules, '@next/env/package.json'),
      JSON.stringify({ name: '@next/env', main: 'index.js' })
    )
    await fs.writeFile(path.join(nodeModules, '@next/env/index.js'), '')

    const output = {
      id: 'node-output',
      type: AdapterOutputType.APP_ROUTE,
      pathname: '/example',
      sourcePage: '/example',
      filePath: path.join(distDir, 'example.js'),
      runtime: 'nodejs',
      assets: {},
      // Next.js hashes the entrypoint itself, keyed relative to the repo root.
      assetsHashes: { 'apps/web/.next/example.js': 'entrypoint-hash' },
      config: {},
    } satisfies FuncOutputs[number]
    const vercelOutputDir = path.join(repoRoot, '.vercel/output')

    await handleNodeOutputs([output], {
      config: {},
      distDir,
      repoRoot,
      projectDir,
      nextVersion: '16.3.0-canary.96',
      isMiddleware: false,
      prerenderFallbackFalseMap: {},
      vercelOutputDir,
    })

    const functionDir = path.join(vercelOutputDir, 'functions/example.func')
    const config = JSON.parse(
      await fs.readFile(path.join(functionDir, '.vc-config.json'), 'utf8')
    )
    expect(config.filePathMap['apps/web/.env']).toBe('apps/web/.env')
    // Every mapped file has a hash...
    expect(
      Object.keys(config.filePathMap).filter((key) => !config.fileHashes[key])
    ).toEqual([])
    // ...and every hash belongs to a mapped file or one written into the
    // function directory (the launcher), never to a bare `.env`.
    expect(config.fileHashes['.env']).toBeUndefined()
    for (const key of Object.keys(config.fileHashes)) {
      if (!(key in config.filePathMap)) {
        await expect(fs.stat(path.join(functionDir, key))).resolves.toBeTruthy()
      }
    }
  })
})

const RSC_CONTENT_TYPE = 'text/x-component'
const HTML_CONTENT_TYPE = 'text/html; charset=utf-8'

// React copies the keys of elements enclosing a postponed boundary into the
// postponed state verbatim, so a localized label reaches the state itself. The
// `ä` here stands in for that: it is a single UTF-16 code unit and two UTF-8
// bytes, which is what makes the two ways of measuring the state disagree.
const POSTPONED_STATE =
  '46[["slug",["%%drp%%","d"]]][1,{"nav":"Doppelgänger"}]null'

const cannotLink = (code: string) =>
  Object.assign(new Error(`link failed with ${code}`), { code })

async function isSameFile(a: string, b: string) {
  return (
    (await fs.stat(a, { bigint: true })).ino ===
    (await fs.stat(b, { bigint: true })).ino
  )
}

describe('handleStaticOutputs', () => {
  let projectDir: string
  let vercelOutputDir: string

  beforeEach(async () => {
    projectDir = await fs.mkdtemp(path.join(os.tmpdir(), 'adapter-static-'))
    vercelOutputDir = path.join(projectDir, '.next/output')
    // A build always has files here, and the handler adds one of its own.
    await fs.mkdir(path.join(vercelOutputDir, 'static/_next/static'), {
      recursive: true,
    })
  })

  afterEach(async () => {
    jest.restoreAllMocks()
    await fs.rm(projectDir, { recursive: true, force: true })
  })

  async function writeBuildFile(name: string, content: string) {
    const filePath = path.join(projectDir, '.next', name)
    await fs.mkdir(path.dirname(filePath), { recursive: true })
    await fs.writeFile(filePath, content)
    return filePath
  }

  function staticFile(
    pathname: string,
    filePath: string
  ): AdapterOutput['STATIC_FILE'] {
    return {
      id: pathname,
      type: AdapterOutputType.STATIC_FILE,
      pathname,
      filePath,
      immutableHash: undefined,
    }
  }

  async function handle(outputs: Array<AdapterOutput['STATIC_FILE']>) {
    await handleStaticOutputs(outputs, {
      config: {},
      vercelConfig: { version: 3, overrides: {} },
      vercelOutputDir,
    })
  }

  const inOutput = (name: string) => path.join(vercelOutputDir, 'static', name)

  it('puts a static file into the output as the file the build wrote', async () => {
    const filePath = await writeBuildFile(
      'static/chunks/main.js',
      'console.log("main")'
    )

    await handle([staticFile('/_next/static/chunks/main.js', filePath)])

    expect(
      await isSameFile(inOutput('_next/static/chunks/main.js'), filePath)
    ).toBe(true)
  })

  // Next.js 16.2 lists the default locale's error pages twice for an app with
  // i18n, and the entries are handled at the same time.
  it.each([2, 3])(
    'accepts the same file for the same destination %i times',
    async (times) => {
      const filePath = await writeBuildFile(
        'server/pages/en/404.html',
        '<html>404</html>'
      )

      await handle(
        Array.from({ length: times }, () => staticFile('/en/404', filePath))
      )

      expect(await isSameFile(inOutput('en/404.html'), filePath)).toBe(true)
    }
  )

  it('accepts the same destination twice when files cannot be linked', async () => {
    jest.spyOn(fs, 'link').mockRejectedValue(cannotLink('EPERM'))
    const filePath = await writeBuildFile(
      'server/pages/en/404.html',
      '<html>404</html>'
    )

    await handle([
      staticFile('/en/404', filePath),
      staticFile('/en/404', filePath),
    ])

    expect(await fs.readFile(inOutput('en/404.html'), 'utf8')).toBe(
      '<html>404</html>'
    )
  })

  // An app that uses both routers gets one placeholder file for the data route
  // of every static page.
  it('gives one file to several destinations', async () => {
    const filePath = await writeBuildFile('server/rsc-fallback.json', '{}')

    await handle([
      staticFile('/about.rsc', filePath),
      staticFile('/contact.rsc', filePath),
    ])

    expect(await isSameFile(inOutput('about.rsc'), filePath)).toBe(true)
    expect(await isSameFile(inOutput('contact.rsc'), filePath)).toBe(true)
  })

  it('replaces a file that is already at the destination', async () => {
    const filePath = await writeBuildFile('static/chunks/main.js', 'new')
    const destination = inOutput('_next/static/chunks/main.js')
    await fs.mkdir(path.dirname(destination), { recursive: true })
    await fs.writeFile(destination, 'old')

    await handle([staticFile('/_next/static/chunks/main.js', filePath)])

    expect(await isSameFile(destination, filePath)).toBe(true)
  })

  // The public folder is copied first, so a folder from it can be where a file
  // has to go. So can one left by an earlier build when `cleanDistDir` is off.
  it('replaces a directory that is already at the destination', async () => {
    const filePath = await writeBuildFile('server/app/feed.body', 'feed')
    await fs.mkdir(inOutput('feed'), { recursive: true })
    await fs.writeFile(path.join(inOutput('feed'), 'old.txt'), 'old')

    await handle([staticFile('/feed', filePath)])

    expect(await isSameFile(inOutput('feed'), filePath)).toBe(true)
  })

  it('copies a file that cannot be linked', async () => {
    jest.spyOn(fs, 'link').mockRejectedValueOnce(cannotLink('EXDEV'))
    const filePath = await writeBuildFile('static/chunks/main.js', 'main')
    const destination = inOutput('_next/static/chunks/main.js')

    await handle([staticFile('/_next/static/chunks/main.js', filePath)])

    expect(await fs.readFile(destination, 'utf8')).toBe('main')
    expect(await isSameFile(destination, filePath)).toBe(false)
  })

  // A link is only shared while it is under way. Once it is done nothing is
  // remembered, so a later build in the same process links its own files.
  it('links the new file when the same destination comes again later', async () => {
    const first = await writeBuildFile('server/pages/en/404.html', 'first')
    await handle([staticFile('/en/404', first)])
    await fs.rm(first)
    const second = await writeBuildFile('server/pages/en/404.html', 'second')

    await handle([staticFile('/en/404', second)])

    expect(await isSameFile(inOutput('en/404.html'), second)).toBe(true)
    expect(await fs.readFile(inOutput('en/404.html'), 'utf8')).toBe('second')
  })

  it('fails when a file is missing, and links that destination afterwards', async () => {
    const filePath = path.join(projectDir, '.next/server/pages/en/404.html')

    await expect(
      handle([staticFile('/en/404', filePath), staticFile('/en/404', filePath)])
    ).rejects.toThrow()

    await writeBuildFile('server/pages/en/404.html', '<html>404</html>')
    await handle([staticFile('/en/404', filePath)])

    expect(await isSameFile(inOutput('en/404.html'), filePath)).toBe(true)
  })
})

describe('handlePrerenderOutputs', () => {
  let vercelOutputDir: string

  beforeEach(async () => {
    vercelOutputDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'adapter-prerender-')
    )
    // The prerender handler writes its fallback into a functions directory that
    // the node output handler has already created by the time it runs.
    await fs.mkdir(path.join(vercelOutputDir, 'functions'), {
      recursive: true,
    })
  })

  afterEach(async () => {
    await fs.rm(vercelOutputDir, { recursive: true, force: true })
  })

  function makePrerenderOutput(
    fallback: AdapterOutput['PRERENDER']['fallback']
  ): AdapterOutput['PRERENDER'] {
    return {
      id: 'prerender-1',
      pathname: '/blog',
      type: AdapterOutputType.PRERENDER,
      parentOutputId: 'parent-1',
      groupId: 1,
      route: '/blog',
      fallback,
      config: { allowQuery: [] },
    }
  }

  // The parent lookup throws when it misses, and giving the parent the same
  // pathname keeps `handlePrerenderOutputs` from symlinking a function dir it
  // does not need for these assertions.
  const parentOutput: FuncOutputs[0] = {
    id: 'parent-1',
    type: AdapterOutputType.PAGES,
    pathname: '/blog',
    filePath: 'pages/blog.js',
    sourcePage: '/blog',
    runtime: 'nodejs',
    assets: {},
    assetsHashes: {},
    config: {},
  }

  const nodeOutputsParentMap = new Map<string, FuncOutputs[0]>([
    ['parent-1', parentOutput],
  ])

  async function handlePrerenderOutput(output: AdapterOutput['PRERENDER']) {
    await handlePrerenderOutputs([output], {
      config: {},
      vercelOutputDir,
      nodeOutputsParentMap,
      rscContentType: RSC_CONTENT_TYPE,
      varyHeader: 'rsc',
    })

    const functionsDir = path.join(vercelOutputDir, 'functions')
    const config = JSON.parse(
      await fs.readFile(
        path.join(functionsDir, 'blog.prerender-config.json'),
        'utf8'
      )
    )

    const fallbackName = (await fs.readdir(functionsDir)).find((name) =>
      name.startsWith('blog.prerender-fallback')
    )
    expect(fallbackName).toBeDefined()

    return {
      contentType: config.initialHeaders['content-type'] as string,
      body: await fs.readFile(path.join(functionsDir, fallbackName as string)),
    }
  }

  // Checks the declared length against the bytes that were actually written,
  // and returns whatever the adapter put behind the state. Reading the body at
  // the declared offset keeps this independent of how long the state happens to
  // be, which is what the CDN does with it too.
  function contentAfterDeclaredState(
    contentType: string,
    body: Buffer,
    origin: string
  ) {
    const declared = contentType.match(
      /^application\/x-nextjs-pre-render; state-length=(\d+); origin=(".*")$/
    )
    expect(declared).not.toBeNull()
    expect(JSON.parse((declared as RegExpMatchArray)[2])).toBe(origin)

    const offset = Number((declared as RegExpMatchArray)[1])
    const state = body.subarray(0, offset).toString('utf8')

    // Guard against passing for an uninteresting reason: a pure ASCII state
    // cannot tell the two measurements apart.
    expect(state).toBe(POSTPONED_STATE)
    expect(Buffer.byteLength(state)).toBeGreaterThan(state.length)

    return body.subarray(offset).toString('utf8')
  }

  it('declares the state length of a document fallback in bytes', async () => {
    const html = '<!DOCTYPE html><html><body>shell</body></html>'
    const filePath = path.join(vercelOutputDir, 'source.html')
    await fs.writeFile(filePath, html)

    const { contentType, body } = await handlePrerenderOutput(
      makePrerenderOutput({ filePath, postponedState: POSTPONED_STATE })
    )

    expect(
      contentAfterDeclaredState(contentType, body, HTML_CONTENT_TYPE)
    ).toBe(html)
  })

  it('declares the state length of an RSC fallback, which holds no content', async () => {
    const { contentType, body } = await handlePrerenderOutput(
      makePrerenderOutput({
        filePath: undefined,
        postponedState: POSTPONED_STATE,
      })
    )

    // The data route has no prerendered content of its own: its flight rows
    // come from the resume, so the state is the whole body and the declared
    // length has to cover all of it.
    expect(contentAfterDeclaredState(contentType, body, RSC_CONTENT_TYPE)).toBe(
      ''
    )
  })

  describe('a fallback without postponed state', () => {
    const html = '<!DOCTYPE html><html><body>page</body></html>'
    let filePath: string
    let fallbackPath: string

    beforeEach(async () => {
      filePath = path.join(vercelOutputDir, 'source.html')
      fallbackPath = path.join(
        vercelOutputDir,
        'functions',
        'blog.prerender-fallback.html'
      )
      await fs.writeFile(filePath, html)
    })

    afterEach(() => {
      jest.restoreAllMocks()
    })

    const blog = () =>
      makePrerenderOutput({
        filePath,
        postponedState: undefined,
        initialHeaders: { 'content-type': HTML_CONTENT_TYPE },
      })

    async function writeFallbacks(
      outputs: Array<AdapterOutput['PRERENDER']>,
      parents = nodeOutputsParentMap
    ) {
      await handlePrerenderOutputs(outputs, {
        config: {},
        vercelOutputDir,
        nodeOutputsParentMap: parents,
        rscContentType: RSC_CONTENT_TYPE,
        varyHeader: 'rsc',
      })
    }

    // A copy can be a block-sharing clone with nothing in the page cache, so
    // the fallback has to be the same file as the one the build wrote.
    it('is the file the build wrote, under a second name', async () => {
      await writeFallbacks([blog()])

      expect(await isSameFile(fallbackPath, filePath)).toBe(true)
    })

    it('is a copy when the file cannot be linked', async () => {
      jest.spyOn(fs, 'link').mockRejectedValueOnce(cannotLink('EXDEV'))

      await writeFallbacks([blog()])

      expect(await fs.readFile(fallbackPath, 'utf8')).toBe(html)
      expect(await isSameFile(fallbackPath, filePath)).toBe(false)
    })

    it.each([2, 3])('accepts the same page %i times', async (times) => {
      await writeFallbacks(Array.from({ length: times }, blog))

      expect(await isSameFile(fallbackPath, filePath)).toBe(true)
    })

    // Every page that returns `notFound: true` falls back to the one 404 page.
    it('gives one file to the fallbacks of several pages', async () => {
      const docs: AdapterOutput['PRERENDER'] = {
        ...blog(),
        id: 'prerender-2',
        pathname: '/docs',
        route: '/docs',
        parentOutputId: 'parent-2',
      }
      const parents = new Map(nodeOutputsParentMap).set('parent-2', {
        ...parentOutput,
        id: 'parent-2',
        pathname: '/docs',
      })

      await writeFallbacks([blog(), docs], parents)

      expect(await isSameFile(fallbackPath, filePath)).toBe(true)
      expect(
        await isSameFile(
          path.join(vercelOutputDir, 'functions/docs.prerender-fallback.html'),
          filePath
        )
      ).toBe(true)
    })
  })

  async function writtenConfigs(outputs: AdapterOutput['PRERENDER'][]) {
    await handlePrerenderOutputs(outputs, {
      config: {},
      vercelOutputDir,
      nodeOutputsParentMap,
      rscContentType: RSC_CONTENT_TYPE,
      varyHeader: 'rsc',
    })

    return Promise.all(
      outputs.map(async (output) =>
        JSON.parse(
          await fs.readFile(
            path.join(
              vercelOutputDir,
              'functions',
              `${output.pathname.slice(1)}.prerender-config.json`
            ),
            'utf8'
          )
        )
      )
    )
  }

  async function writtenConfig(output: AdapterOutput['PRERENDER']) {
    const [config] = await writtenConfigs([output])
    return config
  }

  describe('initialMetadata', () => {
    it('carries compute and htmlSize verbatim', async () => {
      const config = await writtenConfig({
        ...makePrerenderOutput(undefined),
        // Each classified output supplies its own taxonomy. The adapter carries
        // only `compute` and `htmlSize`.
        routeType: 'page',
        response: 'initial',
        compute: 'resuming',
        // Zero is a real shell size — a shell that postponed everything —
        // and must survive a presence test rather than a truthiness test.
        htmlSize: 0,
      })

      expect(config.initialMetadata).toEqual({
        compute: 'resuming',
        htmlSize: 0,
      })
      // The rest of the taxonomy is deliberately not forwarded.
      expect(config).not.toHaveProperty('routeType')
      expect(config).not.toHaveProperty('response')
      expect(config).not.toHaveProperty('htmlSize')
    })

    it('omits htmlSize when the output has no HTML shell', async () => {
      // Route handlers are classified but have no HTML shell to measure.
      const config = await writtenConfig({
        ...makePrerenderOutput(undefined),
        routeType: 'route',
        response: 'complete',
        compute: 'static',
      })

      expect(config.initialMetadata).toEqual({ compute: 'static' })
      expect(config.initialMetadata).not.toHaveProperty('htmlSize')
    })

    it('omits initialMetadata when Next.js supplied no compute', async () => {
      // Unclassified outputs and builds from older Next.js versions must not
      // gain an empty metadata object.
      const config = await writtenConfig(makePrerenderOutput(undefined))

      expect(config).not.toHaveProperty('initialMetadata')
    })
  })

  describe('onMiss', () => {
    it.each([
      {
        name: 'complete static output',
        response: 'complete',
        compute: 'static',
        onMiss: 'sync',
      },
      {
        name: 'HTML with client-only pending UI',
        response: 'initial',
        compute: 'static',
        onMiss: 'sync',
      },
      {
        name: 'static navigation without a fallback',
        response: 'empty',
        compute: 'static',
        onMiss: 'sync',
      },
      {
        name: 'explicitly blocking parameter matching',
        response: 'empty',
        compute: 'blocking',
        onMiss: 'sync',
      },
      {
        name: 'partial HTML with server continuation',
        response: 'initial',
        compute: 'resuming',
        onMiss: 'dynamic',
      },
      {
        name: 'request-time rendering without initial content',
        response: 'empty',
        compute: 'dynamic',
        onMiss: 'dynamic',
      },
    ] as const)(
      'emits $onMiss for $name',
      async ({ response, compute, onMiss }) => {
        const config = await writtenConfig({
          ...makePrerenderOutput(undefined),
          routeType: 'page',
          response,
          compute,
        })

        expect(config.onMiss).toBe(onMiss)
      }
    )

    it('derives independent HTML and full-route RSC policies within a group', async () => {
      const [htmlConfig, rscConfig] = await writtenConfigs([
        {
          ...makePrerenderOutput(undefined),
          routeType: 'shell',
          response: 'complete',
          compute: 'static',
          htmlSize: 128,
        },
        {
          ...makePrerenderOutput(undefined),
          id: 'prerender-2',
          pathname: '/blog.rsc',
          routeType: 'shell',
          response: 'empty',
          compute: 'dynamic',
        },
      ])

      expect(htmlConfig.onMiss).toBe('sync')
      expect(htmlConfig.initialMetadata).toEqual({
        compute: 'static',
        htmlSize: 128,
      })
      expect(rscConfig.onMiss).toBe('dynamic')
      expect(rscConfig.initialMetadata).toEqual({ compute: 'dynamic' })
    })

    it.each([
      '/blog',
      '/blog.rsc',
      '/blog.segments/_full.segment.rsc',
      '/blog.json',
    ])('omits onMiss for unclassified output %s', async (pathname) => {
      const config = await writtenConfig({
        ...makePrerenderOutput(undefined),
        pathname,
      })

      expect(config).not.toHaveProperty('onMiss')
    })

    it('omits onMiss for Route Handler outputs', async () => {
      const config = await writtenConfig({
        ...makePrerenderOutput(undefined),
        routeType: 'route',
        response: 'complete',
        compute: 'static',
      })

      expect(config).not.toHaveProperty('onMiss')
      expect(config.initialMetadata).toEqual({ compute: 'static' })
    })
  })
})
