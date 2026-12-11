import { nextTestSetup } from 'e2e-utils'
import {
  fetchViaHTTP,
  findPort,
  initNextServerScript,
  killApp,
  retry,
} from 'next-test-utils'
import { request, type IncomingMessage } from 'http'
import { once } from 'events'
import { promises as fs } from 'fs'
import { delimiter, join } from 'path'
import stripAnsi from 'strip-ansi'

// route.rs is an experimental, Turbopack-only convention. Deployments and adapter builds do not
// support it yet, so those runs would only report the "not supported" error.
// @force-gate turbopack && !deploy && !adapter
describe('native-route-rust', () => {
  const { next, isNextDev } = nextTestSetup({
    files: __dirname,
    env: {
      // Node's route-table watcher needs polling in this fixture, as Turbopack's does.
      WATCHPACK_POLLING: '50',
      TURBO_ENGINE_IGNORE_DIRTY: '1',
      TURBO_ENGINE_SNAPSHOT_IDLE_TIMEOUT_MILLIS: '1000',
      TURBO_ENGINE_SNAPSHOT_MIN_ACTIVE_TIME_MILLIS: '0',
    },
  })
  // The first request compiles the SDK and every route with a cold cargo cache. A production
  // build does the same before the server starts.
  const coldBuildTimeout = 240_000
  const hello = 'app/hello/route.rs'
  const workerPids = new Set<number>()

  async function getJson(path: string, init?: RequestInit) {
    const response = await next.fetch(path, init)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('application/json')
    return response.json()
  }

  /** POST with `Transfer-Encoding: chunked`, so the request carries no content-length. */
  async function postChunked(path: string, chunks: string[]) {
    const url = new URL(next.url)
    const req = request({
      hostname: url.hostname,
      port: url.port,
      path,
      method: 'POST',
      headers: {
        'transfer-encoding': 'chunked',
        'content-type': 'application/octet-stream',
      },
    })
    for (const chunk of chunks) req.write(chunk)
    req.end()
    const [response] = (await once(req, 'response')) as [IncomingMessage]
    const body: Buffer[] = []
    for await (const chunk of response) body.push(chunk as Buffer)
    return {
      status: response.statusCode,
      headers: response.headers,
      body: Buffer.concat(body).toString(),
    }
  }

  it(
    'serves a GET handler with a JSON body and content type',
    async () => {
      const response = await next.fetch('/hello')
      expect(response.status).toBe(200)
      expect(response.headers.get('content-type')).toBe('application/json')
      expect(await response.json()).toEqual({ message: 'Hello from Rust!' })
    },
    coldBuildTimeout
  )

  it('compiles route.rs with the dev profile in next dev and the release profile in a build', async () => {
    // `debug_assertions` is on in cargo's dev profile and off in its release profile.
    expect(await getJson('/profile')).toEqual({ debugAssertions: isNextDev })
  })

  it('echoes a POST body sent without content-length', async () => {
    const chunks = ['first chunk, ', 'second chunk, ', 'café 日本']
    const result = await postChunked('/echo', chunks)
    expect(result.status).toBe(201)
    expect(result.headers['content-type']).toBe('application/octet-stream')
    expect(result.body).toBe(chunks.join(''))

    // A body with a content-length takes the same path.
    const response = await next.fetch('/echo', {
      method: 'POST',
      body: 'with length',
    })
    expect(response.status).toBe(201)
    expect(await response.text()).toBe('with length')
  })

  it('passes [id], [...slug] and [[...slug]] parameter values to the handler', async () => {
    expect(await getJson('/items/42')).toMatchObject({
      id: '42',
      path: '/items/42',
    })
    expect(await getJson('/items/caf%C3%A9')).toMatchObject({ id: 'café' })

    expect(await getJson('/blog/a/b/c')).toMatchObject({
      slug: ['a', 'b', 'c'],
      joined: 'a/b/c',
    })
    // An encoded slash stays inside its segment.
    expect(await getJson('/blog/a%2Fb/c')).toMatchObject({
      slug: ['a/b', 'c'],
      path: '/blog/a%2Fb/c',
    })

    expect(await getJson('/docs')).toMatchObject({ slug: null, joined: null })
    expect(await getJson('/docs/x/y')).toMatchObject({ slug: ['x', 'y'] })
    expect(await getJson('/docs/a%2Fb')).toMatchObject({ slug: ['a/b'] })
  })

  it('answers HEAD without a body, OPTIONS with a sorted Allow header, and 405 for an undefined method', async () => {
    const head = await next.fetch('/methods', { method: 'HEAD' })
    expect(head.status).toBe(200)
    expect(head.headers.get('content-type')).toBe('text/plain')
    expect(head.headers.get('x-method')).toBe('HEAD')
    expect(await head.text()).toBe('')

    const options = await next.fetch('/methods', { method: 'OPTIONS' })
    expect(options.status).toBe(204)
    expect(options.headers.get('allow')).toBe('GET, HEAD, OPTIONS, POST, PUT')
    expect(await options.text()).toBe('')

    const missing = await next.fetch('/methods', { method: 'DELETE' })
    expect(missing.status).toBe(405)
    expect(missing.headers.get('allow')).toBe('GET, HEAD, OPTIONS, POST, PUT')

    // The declared methods still work.
    expect(await (await next.fetch('/methods')).text()).toBe('methods: get')
    const post = await next.fetch('/methods', { method: 'POST' })
    expect(post.status).toBe(201)
    expect(await post.text()).toBe('methods: post')
  })

  it('gives the handler the destination URL of a next.config rewrite', async () => {
    expect(await getJson('/alias/7')).toEqual({
      id: '7',
      path: '/items/7',
      q: 'rewritten',
    })
    expect(await getJson('/blog-alias/p/q')).toMatchObject({
      slug: ['p', 'q'],
      path: '/blog/p/q',
    })
  })

  it(
    'serves route.go and route.rs from the same app',
    async () => {
      const go = await getJson('/go-neighbor')
      expect(go).toMatchObject({ language: 'go' })
      const rust = await getJson('/hello')
      expect(rust).toEqual({ message: 'Hello from Rust!' })
      // Two languages, two worker processes.
      const pid = (await getJson('/pid')).pid
      expect(pid).not.toBe(go.pid)
    },
    coldBuildTimeout
  )

  // @force-gate dev
  it(
    'serves the new response after route.rs is edited',
    async () => {
      expect(await getJson('/hello')).toEqual({ message: 'Hello from Rust!' })
      const before = (await getJson('/pid')).pid
      workerPids.add(before)

      await next.patchFile(hello, (source) =>
        source.replace('Hello from Rust!', 'Edited in dev')
      )
      await retry(async () => {
        expect(await getJson('/hello')).toEqual({ message: 'Edited in dev' })
      }, 60_000)

      await next.patchFile(hello, (source) =>
        source.replace('Edited in dev', 'Hello from Rust!')
      )
      await retry(async () => {
        expect(await getJson('/hello')).toEqual({ message: 'Hello from Rust!' })
      }, 60_000)

      // Every route lives in the one executable, so the edit replaced the worker.
      await retry(async () => {
        const after = (await getJson('/pid')).pid
        expect(after).not.toBe(before)
        workerPids.add(after)
        expect(() => process.kill(before, 0)).toThrow()
      }, 30_000)
    },
    coldBuildTimeout
  )

  // @force-gate dev
  it(
    'serves a route.rs added while the server runs and stops serving it once removed',
    async () => {
      const added = 'app/added/[name]/route.rs'
      expect((await next.fetch('/added/one')).status).toBe(404)
      await next.patchFile(
        added,
        `use nextjs::{Request, Response};

pub fn GET(req: &Request) -> Response {
    Response::new(200).body(format!("added {}", req.param("name").unwrap_or_default()))
}
`
      )
      try {
        await retry(async () => {
          const response = await next.fetch('/added/one')
          expect(response.status).toBe(200)
          expect(await response.text()).toBe('added one')
        }, 60_000)
        // The other routes live in the same executable and keep answering.
        expect(await getJson('/hello')).toEqual({ message: 'Hello from Rust!' })
      } finally {
        await next.deleteFile(added)
      }
      await retry(async () => {
        expect((await next.fetch('/added/one')).status).toBe(404)
      }, 60_000)
      expect(await getJson('/hello')).toEqual({ message: 'Hello from Rust!' })
    },
    coldBuildTimeout
  )

  // @force-gate dev
  it(
    'does not serve a stale build after an edit made while the server was stopped',
    async () => {
      expect(await getJson('/hello')).toEqual({ message: 'Hello from Rust!' })
      await next.stop()
      try {
        await next.patchFile(hello, (source) =>
          source.replace('Hello from Rust!', 'Edited offline')
        )
        await next.start()
        await retry(async () => {
          expect(await getJson('/hello')).toEqual({ message: 'Edited offline' })
        }, 60_000)
      } finally {
        await next.patchFile(hello, (source) =>
          source.replace('Edited offline', 'Hello from Rust!')
        )
      }
      await retry(async () => {
        expect(await getJson('/hello')).toEqual({ message: 'Hello from Rust!' })
      }, 60_000)
    },
    coldBuildTimeout
  )

  // @force-gate dev
  it(
    'surfaces a compile error and recovers after the fix',
    async () => {
      expect(await getJson('/hello')).toEqual({ message: 'Hello from Rust!' })
      const outputStart = next.cliOutput.length
      await next.patchFile(
        hello,
        (source) =>
          source.replace(
            'Response::new(200)',
            'let broken: u32 = "not a number";\n    Response::new(200)'
          ),
        async () => {
          await retry(async () => {
            const response = await next.fetch('/hello')
            expect(response.status).toBe(500)
            expect(stripAnsi(await response.text())).toContain(
              'mismatched types'
            )
          }, 60_000)
          const output = stripAnsi(next.cliOutput.slice(outputStart))
          expect(output).toContain('mismatched types')
          expect(output).toContain('app/hello/route.rs')
          // Other routes keep their worker while one route fails to compile.
          // (The failed build replaces nothing, so the old executable still answers them.)
        }
      )

      await retry(async () => {
        expect(await getJson('/hello')).toEqual({ message: 'Hello from Rust!' })
      }, 60_000)
    },
    coldBuildTimeout
  )

  // @force-gate dev
  it('reports route.rs beside route.ts as a conflict in dev and recovers', async () => {
    const route = 'app/hello/route.ts'
    try {
      await next.patchFile(
        route,
        'export function GET() { return new Response("conflict") }'
      )
      await retry(async () => {
        const response = await next.fetch('/hello')
        expect(response.status).toBe(500)
        expect(await response.text()).toContain(
          'Conflicting App Router handlers'
        )
      }, 60_000)
    } finally {
      await next.deleteFile(route)
    }
    await retry(async () => {
      expect(await getJson('/hello')).toEqual({ message: 'Hello from Rust!' })
    }, 60_000)
  })

  // @force-gate dev
  it(
    'reports the disabled experiment in dev and recovers when it is enabled',
    async () => {
      const config = await next.readFile('next.config.ts')
      try {
        await next.stop()
        await next.patchFile(
          'next.config.ts',
          config.replace('rustRoutes: true', 'rustRoutes: false')
        )
        // The compiler is never needed, so a missing toolchain does not matter.
        await next.start({ env: { TURBOPACK_CARGO: '/missing-cargo' } })
        expect((await next.fetch('/hello')).status).toBe(500)
        expect(next.cliOutput).toContain(
          'route.rs requires experimental.rustRoutes: true'
        )
      } finally {
        await next.stop()
        await next.patchFile('next.config.ts', config)
        await next.start()
      }
      expect(await getJson('/hello')).toEqual({ message: 'Hello from Rust!' })
    },
    coldBuildTimeout
  )

  // Keep this the last test: it stops the server.
  it('leaves no worker process after the server stops', async () => {
    const pids = new Set(workerPids)
    for (const path of ['/pid', '/go-neighbor']) {
      pids.add((await getJson(path)).pid)
    }
    const rust = (await getJson('/pid')).pid
    expect(rust).toEqual(expect.any(Number))
    // The worker is alive while the server runs.
    expect(() => process.kill(rust, 0)).not.toThrow()

    await next.stop()
    await retry(async () => {
      for (const pid of pids) {
        expect(() => process.kill(pid, 0)).toThrow()
      }
    }, 30_000)
  })
})

// Each test builds the app with a changed project. A build is the same compiler path in dev
// and in production, and it reports every issue instead of the first one.
// @force-gate turbopack && !deploy && !adapter
describe('native-route-rust build diagnostics', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
  })
  const build = () =>
    next.runCommand(['build', '--turbopack'], {
      env: {
        IS_WEBPACK_TEST: '',
        IS_TURBOPACK_TEST: '1',
        NEXT_RSPACK: '',
        NEXT_TEST_USE_RSPACK: '',
      },
    })

  it('reports route.rs without the experiment before invoking the compiler', async () => {
    await next.patchFile(
      'next.config.ts',
      (config) => config!.replace('rustRoutes: true', 'rustRoutes: false'),
      async () => {
        const result = await next.runCommand(['build', '--turbopack'], {
          env: {
            // Nothing must try to run cargo.
            TURBOPACK_CARGO: '/missing-cargo',
            IS_TURBOPACK_TEST: '1',
            IS_WEBPACK_TEST: '',
          },
        })
        expect(result.exitCode).not.toBe(0)
        expect(result.cliOutput).toContain(
          'route.rs requires experimental.rustRoutes: true'
        )
      }
    )
  })

  it('reports route.rs beside route.ts as a conflict', async () => {
    await next.patchFile(
      'app/hello/route.ts',
      'export function GET() { return new Response("conflict") }',
      async () => {
        const result = await build()
        expect(result.exitCode).not.toBe(0)
        expect(result.cliOutput).toContain('Conflicting App Router handlers')
        expect(result.cliOutput).toContain('route.rs')
        expect(result.cliOutput).toContain('route.ts')
      }
    )
  }, 240_000)

  it('reports a missing toolchain as an issue that names TURBOPACK_CARGO', async () => {
    const result = await next.runCommand(['build', '--turbopack'], {
      env: {
        TURBOPACK_CARGO: '/missing-cargo',
        IS_TURBOPACK_TEST: '1',
        IS_WEBPACK_TEST: '',
      },
    })
    expect(result.exitCode).not.toBe(0)
    expect(result.cliOutput).toContain('TURBOPACK_CARGO')
    expect(result.cliOutput).not.toContain('panicked')
  }, 240_000)

  it('reports route.rs as unsupported when an adapter is configured', async () => {
    await next.patchFile(
      'next.config.ts',
      (config) =>
        config!.replace(
          'watchOptions:',
          `adapterPath: ${JSON.stringify(join(next.testDir, 'noop-adapter.mjs'))},\n  watchOptions:`
        ),
      async () => {
        const result = await build()
        expect(result.exitCode).not.toBe(0)
        expect(stripAnsi(result.cliOutput)).toContain(
          'route.rs is not supported with adapters yet'
        )
      }
    )
  }, 240_000)

  it('reports a route.rs without handler functions', async () => {
    await next.patchFile(
      'app/hello/route.rs',
      'use nextjs::{Request, Response};\n\nfn GET(_: &Request) -> Response { Response::new(200) }\n',
      async () => {
        const result = await build()
        expect(result.exitCode).not.toBe(0)
        const output = stripAnsi(result.cliOutput)
        expect(output).toContain('declares no handler')
        expect(output).toContain('`fn GET` without `pub`')
      }
    )
  }, 240_000)

  it('reports a Rust compile error with the compiler diagnostics', async () => {
    await next.patchFile(
      'app/hello/route.rs',
      (source) =>
        source.replace(
          'Response::new(200)',
          'let broken: u32 = "not a number";\n    Response::new(200)'
        ),
      async () => {
        const result = await build()
        expect(result.exitCode).not.toBe(0)
        const output = stripAnsi(result.cliOutput)
        expect(output).toContain('mismatched types')
        expect(output).toContain('app/hello/route.rs')
      }
    )
  }, 240_000)
})

// The handler's route pattern includes basePath, while the route ID that selects it does not.
// @force-gate turbopack && !deploy && !adapter
describe('native-route-rust with basePath', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
  })

  beforeAll(async () => {
    await next.patchFile('next.config.ts', (config) =>
      config.replace('watchOptions:', "basePath: '/base',\n  watchOptions:")
    )
    await next.start()
  })

  it('serves route.rs parameters and the request path under basePath', async () => {
    const hello = await next.fetch('/base/hello')
    expect(hello.status).toBe(200)
    expect(await hello.json()).toEqual({ message: 'Hello from Rust!' })

    const item = await next.fetch('/base/items/42')
    expect(item.status).toBe(200)
    expect(await item.json()).toMatchObject({
      id: '42',
      path: '/base/items/42',
    })

    const blog = await next.fetch('/base/blog/a%2Fb/c')
    expect(blog.status).toBe(200)
    expect(await blog.json()).toMatchObject({
      slug: ['a/b', 'c'],
      path: '/base/blog/a%2Fb/c',
    })

    // Without the prefix the route does not exist.
    expect((await next.fetch('/items/42')).status).toBe(404)
  }, 240_000)
})

// Standalone output is a self-hosted production build, so it must run without a Rust toolchain.
// @force-gate turbopack && start && !deploy && !adapter
describe('native-route-rust with standalone output', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
  })

  it('serves Rust routes from .next/standalone/server.js without a Rust toolchain', async () => {
    // Only rustRoutes is on, so only the Rust executable has to be copied. The fixture's
    // route.go would need goRoutes.
    await next.patchFile('next.config.ts', (config) =>
      config
        .replace('experimental:', "output: 'standalone',\n  experimental:")
        .replace('goRoutes: true', 'goRoutes: false')
    )
    await next.deleteFile('app/go-neighbor/route.go')
    const result = await next.build()
    expect(result.exitCode).toBe(0)
    expect(result.cliOutput).not.toContain('Failed to copy traced files')

    const standaloneDir = join(next.testDir, '.next/standalone')
    const manifest = await next.readJSON(
      '.next/standalone/.next/server/app-paths-manifest.json'
    )
    const entry = manifest['/items/[id]/route']
    expect(entry).toMatch(/\.native\.json$/)
    const descriptor = JSON.parse(
      await fs.readFile(join(standaloneDir, '.next/server', entry), 'utf8')
    )
    expect(descriptor.language).toBe('rust')
    expect(descriptor.executable).toMatch(/^rust-routes-/)
    const metadata = await fs.stat(
      join(standaloneDir, '.next/server', descriptor.executable)
    )
    if (process.platform !== 'win32') expect(metadata.mode & 0o111).not.toBe(0)

    // The standalone server must not fall back to the original build output.
    await next.renameFolder('.next/standalone', 'standalone')
    await next.renameFolder('.next', '.next-original')

    const port = await findPort()
    let output = ''
    const server = await initNextServerScript(
      join(next.testDir, 'standalone/server.js'),
      /- Local:/,
      {
        ...process.env,
        PORT: String(port),
        HOSTNAME: '127.0.0.1',
        // Neither cargo nor rustc can be found, and the server must not need them.
        TURBOPACK_CARGO: '/missing-cargo',
        PATH: (process.env.PATH ?? '')
          .split(delimiter)
          .filter((dir) => !/[\\/]\.cargo[\\/]bin$/.test(dir))
          .join(delimiter),
      },
      undefined,
      {
        cwd: next.testDir,
        onStdout: (message) => (output += message),
        onStderr: (message) => (output += message),
      }
    )
    try {
      const origin = `http://127.0.0.1:${port}`

      const hello = await fetchViaHTTP(origin, '/hello')
      expect(hello.status).toBe(200)
      expect(hello.headers.get('content-type')).toBe('application/json')
      expect(await hello.json()).toEqual({ message: 'Hello from Rust!' })

      const item = await fetchViaHTTP(origin, '/items/standalone', { q: 'x' })
      expect(item.status).toBe(200)
      expect(await item.json()).toEqual({
        id: 'standalone',
        path: '/items/standalone',
        q: 'x',
      })

      const rewritten = await fetchViaHTTP(origin, '/alias/7')
      expect(rewritten.status).toBe(200)
      expect((await rewritten.json()).id).toBe('7')

      const options = await fetchViaHTTP(origin, '/methods', undefined, {
        method: 'OPTIONS',
      })
      expect(options.status).toBe(204)
      expect(options.headers.get('allow')).toBe('GET, HEAD, OPTIONS, POST, PUT')
    } finally {
      await killApp(server)
    }
    expect(output).not.toContain('Error')
  }, 360_000)
})
