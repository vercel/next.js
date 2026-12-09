import type { NextInstance } from 'e2e-utils'
import { fetchViaRawHttp, findPort, retry } from 'next-test-utils'
import { promises as fs } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { spawn } from 'child_process'
import { once } from 'events'

/**
 * Rebuilds with an adapter, then runs the emitted Go middleware executable
 * the way a hosting platform does: directly, with original request URLs.
 */
export async function withAdapterProxy(
  next: NextInstance,
  callback: (origin: string) => Promise<void>
) {
  await next.stop()
  const config = await next.readFile('next.config.ts')
  await next.patchFile(
    'next.config.ts',
    config.replace(
      'experimental: {',
      `adapterPath: ${JSON.stringify(join(next.testDir, 'capture-adapter.mjs'))}, experimental: {`
    )
  )
  await next.build()
  const output = JSON.parse(await next.readFile('go-proxy-output.json'))
  const directory = await fs.mkdtemp(join(tmpdir(), 'go-proxy-function-'))
  const binary = join(
    directory,
    process.platform === 'win32' ? 'user-server.exe' : 'user-server'
  )
  await fs.copyFile(output.filePath, binary)
  await fs.chmod(binary, 0o755)
  const port = await findPort()
  const child = spawn(binary, [], {
    cwd: directory,
    env: { ...process.env, PORT: String(port) },
    stdio: 'ignore',
  })
  const origin = `http://127.0.0.1:${port}`
  try {
    await retry(async () => {
      const response = await fetch(`${origin}/native-proxy/inspect`)
      expect(response.headers.get('x-middleware-next')).toBe('1')
    })
    await callback(origin)
  } finally {
    const exited = once(child, 'exit')
    child.kill()
    await exited
    await fs.rm(directory, { recursive: true, force: true })
  }
}

export const pagesRouterError =
  'proxy.go is only supported in App Router applications'
export const i18nError = 'proxy.go does not support the i18n configuration'

/**
 * Starts the dev server or runs a production build, and returns whether the
 * proxy works and the output of that run.
 */
export async function startOrBuild(
  next: NextInstance,
  isNextDev: boolean,
  proxyWorks: (next: NextInstance) => Promise<boolean>
) {
  if (isNextDev) {
    // Starting the dev server resets the CLI output.
    await next.start()
    try {
      return { ok: await proxyWorks(next), output: next.cliOutput }
    } finally {
      await next.stop()
    }
  }
  const { exitCode, cliOutput } = await next.build()
  return { ok: exitCode === 0, output: cliOutput }
}

/** Expects the dev server to report, or a production build to fail with, `message`. */
export async function expectProxyGoError(
  next: NextInstance,
  isNextDev: boolean,
  message: string
) {
  if (isNextDev) {
    await next.start()
    try {
      expect((await next.fetch('/')).status).toBe(500)
      await retry(() => {
        expect(next.cliOutput).toContain(message)
      })
    } finally {
      await next.stop()
    }
  } else {
    const { exitCode, cliOutput } = await next.build()
    expect(exitCode).not.toBe(0)
    expect(cliOutput).toContain(message)
  }
}

// proxy.go keeps query values ending in .rsc, does not promote client nxtP
// names, and authorizes segment prefetches as their page. proxy.ts does none of
// these, so these paths are asserted through `expected` instead.
const stricterThanProxyTs = [
  '/native-proxy/inspect?q=a.rsc',
  '/native-proxy/inspect?nxtPslug=a&slug=b',
  '/native-proxy/inspect.segments/_tree.segment.rsc',
  '/native-proxy/inspect.segments/$c$children/__PAGE__.segment.rsc',
]
const stricterExpected = [
  ['/native-proxy/inspect?q=a.rsc', '/native-proxy/inspect?q=a.rsc'],
  [
    '/native-proxy/inspect?nxtPslug=a&slug=b',
    '/native-proxy/inspect?nxtPslug=a&slug=b',
  ],
  ['/native-proxy/inspect.segments/_tree.segment.rsc', '/native-proxy/inspect'],
  [
    '/native-proxy/inspect.segments/$c$children/__PAGE__.segment.rsc',
    '/native-proxy/inspect',
  ],
]

function hasRSCSegment(url: string) {
  return url
    .split('?', 1)[0]
    .split('/')
    .some((segment) => {
      try {
        const decoded = decodeURIComponent(segment)
        return decoded.endsWith('.rsc') || decoded.includes('.rsc?')
      } catch {
        return true
      }
    })
}

type RequestURLVariant = {
  name: string
  config: string
  basePath: string
  expected: string[][]
}

export const requestURLVariants = {
  defaultConfig: {
    name: 'default config',
    config: '',
    basePath: '',
    expected: [
      ['/native-proxy/inspect.rsc?x=1', '/native-proxy/inspect?x=1'],
      ['/native-proxy/x/../inspect', '/native-proxy/inspect'],
      ['/native-proxy/inspect?_rsc=abc&a=1', '/native-proxy/inspect?a=1'],
      ['/native-proxy/inspect?', '/native-proxy/inspect'],
      ...stricterExpected,
    ],
  },
  basePath: {
    name: 'basePath',
    config: `basePath: '/docs',`,
    basePath: '/docs',
    expected: [
      ['/native-proxy/inspect.rsc?x=1', '/native-proxy/inspect?x=1'],
      ['/native-proxy/x/../inspect', '/native-proxy/inspect'],
      ['/native-proxy/inspect?_rsc=abc&a=1', '/native-proxy/inspect?a=1'],
      ['/native-proxy/inspect?', '/native-proxy/inspect'],
      ...stricterExpected,
    ],
  },
  trailingSlash: {
    name: 'trailingSlash',
    config: 'trailingSlash: true,',
    basePath: '',
    expected: [
      ['/native-proxy/inspect/', '/native-proxy/inspect/'],
      ['/native-proxy/inspect/?x=1', '/native-proxy/inspect/?x=1'],
      ['/native-proxy/inspect.rsc?x=1', '/native-proxy/inspect?x=1'],
    ],
  },
  skipProxyUrlNormalize: {
    name: 'skipProxyUrlNormalize',
    config: 'skipProxyUrlNormalize: true,',
    basePath: '',
    expected: [
      ['/native-proxy/inspect.rsc?x=1', '/native-proxy/inspect?x=1'],
      [
        '/native-proxy/inspect?_rsc=abc&a=1',
        '/native-proxy/inspect?_rsc=abc&a=1',
      ],
      ['/native-proxy/inspect?', '/native-proxy/inspect?'],
      ...stricterExpected,
    ],
  },
  basePathAndSkipProxyUrlNormalize: {
    name: 'basePath and skipProxyUrlNormalize',
    config: `basePath: '/docs', skipProxyUrlNormalize: true,`,
    basePath: '/docs',
    expected: [
      ['/native-proxy/inspect.rsc?x=1', '/native-proxy/inspect?x=1'],
      [
        '/native-proxy/inspect?_rsc=abc&a=1',
        '/native-proxy/inspect?_rsc=abc&a=1',
      ],
      ['/native-proxy/inspect?', '/native-proxy/inspect?'],
      ...stricterExpected,
    ],
  },
} satisfies Record<string, RequestURLVariant>

export async function expectProxyRequestURLs(
  next: NextInstance,
  { config: options, basePath, expected }: RequestURLVariant
) {
  const paths = [
    '',
    '/',
    '/native-proxy/inspect',
    '/native-proxy/inspect/',
    '/native-proxy/inspect?x=1',
    '/native-proxy/inspect/?x=1',
    '/native-proxy/inspect.rsc',
    '/native-proxy/inspect.rsc?x=1',
    '/native-proxy/inspect?q=a.rsc',
    '/native-proxy/a.rsc.rsc',
    '/native-proxy/inspect%2Ersc',
    '/native-proxy/a%2Fb',
    '/native-proxy/inspect.segments/_tree.segment.rsc',
    '/native-proxy/inspect.segments/$c$children/__PAGE__.segment.rsc',
    '/en/native-proxy/inspect',
    '/index.rsc',
    '/native-proxy/x/../inspect',
    '/native-proxy/x/%2e%2e/inspect',
    '/native-proxy/inspect?',
    '/native-proxy/inspect?_rsc=abc&a=1',
    '/native-proxy/inspect?nxtPslug=a&slug=b',
    '/native-proxy/inspect?a+b=c%20d&e',
    '/native-proxy/caf%C3%A9|x',
  ].map((path) => basePath + path || '/')

  async function receivedURLs(origin: string) {
    const received: Record<string, string | null> = {}
    for (const path of paths) {
      // Send the raw path, without client-side URL normalization.
      const response = await fetchViaRawHttp(origin, path)
      received[path] = response.headers.get('x-go-url')
    }
    return received
  }

  const config = await next.readFile('next.config.ts')
  const proxy = await next.readFile('proxy.go')
  const withOptions = config.replace(
    'experimental: {',
    `${options} experimental: {`
  )
  try {
    await next.patchFile('next.config.ts', withOptions)
    await next.start()
    const goStart = await receivedURLs(next.url)
    let goAdapter: Record<string, string | null> = {}
    await withAdapterProxy(next, async (origin) => {
      goAdapter = await receivedURLs(origin)
    })

    await next.stop()
    await next.patchFile('next.config.ts', withOptions)
    await next.deleteFile('proxy.go')
    await next.patchFile(
      'proxy.ts',
      `import { NextResponse, type NextRequest } from 'next/server'
         export function proxy(request: NextRequest) {
           const { origin } = new URL(request.url)
           const response = NextResponse.next()
           response.headers.set('x-go-url', request.url.slice(origin.length))
           return response
         }`
    )
    await next.start()
    const tsStart = await receivedURLs(next.url)

    const p = (path: string) => basePath + path
    expect(goStart).toMatchObject(
      Object.fromEntries(expected.map(([path, url]) => [p(path), p(url)]))
    )
    // Routing that happens before the proxy, such as trailing slash
    // redirects, is the platform's job, so only requests that reached
    // proxy.ts under next start are compared.
    const reachedProxy = paths.filter((path) => tsStart[path] !== null)
    expect(reachedProxy.length).toBeGreaterThanOrEqual(10)
    for (const path of reachedProxy) {
      // proxy.go normalizes the URL itself under next start too, so the
      // adapter executable receives the same URL.
      expect({ path, url: goAdapter[path] }).toEqual({
        path,
        url: goStart[path],
      })
      if (stricterThanProxyTs.some((stricter) => p(stricter) === path)) {
        continue
      }
      // proxy.go rejects paths that would still carry an RSC suffix after
      // its transport suffix is removed, and otherwise matches proxy.ts.
      expect({ path, url: goStart[path] }).toEqual({
        path,
        url: hasRSCSegment(tsStart[path]!) ? null : tsStart[path],
      })
    }
  } finally {
    await next.stop()
    await next.deleteFile('proxy.ts')
    await next.patchFile('proxy.go', proxy)
    await next.patchFile('next.config.ts', config)
  }
}
