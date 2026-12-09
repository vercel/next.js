import path from 'path'
import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

// The preload simulates restricted connections in a local child process, not
// a deployment.
// @force-gate !deploy
// @force-gate turbopack
describe('turbopack css node process connect failure', () => {
  const { next, isNextDev } = nextTestSetup({
    files: path.join(__dirname, 'fixture'),
    skipStart: true,
    nextConfig: {
      experimental: { turbopackPluginRuntimeStrategy: 'childProcesses' },
    },
  })

  function denyWorkerConnect(transport: 'tcp' | 'ipc') {
    return {
      NODE_OPTIONS: `--require "${path.join(next.testDir, 'deny-worker-connect.js')}"`,
      TEST_DENY_WORKER_CONNECT: transport,
    }
  }

  it('runs PostCSS when the worker cannot connect over loopback TCP', async () => {
    await next.start({ env: denyWorkerConnect('tcp') })
    try {
      const $ = await next.render$('/')
      expect($('p.hello').text()).toBe('hello world')

      const hrefs = $('link[rel="stylesheet"]')
        .map((_, el) => $(el).attr('href'))
        .get()
      const inlined = $('style')
        .map((_, el) => $(el).text())
        .get()
      const stylesheets = await Promise.all(
        hrefs.map(async (href) => (await next.fetch(href)).text())
      )
      expect([...stylesheets, ...inlined].join('\n')).toMatch(
        /--postcss-worker-ipc:\s*working/
      )
    } finally {
      await next.stop()
      // The failure case must run PostCSS again, not load a cached transform.
      await next.clean()
    }
  })

  it('reports an actionable error when the CSS worker cannot connect over local IPC', async () => {
    const env = denyWorkerConnect('ipc')

    let cliOutput: string
    if (isNextDev) {
      await next.start({ env })
      // Compiling the page runs PostCSS on its global CSS.
      await next.fetch('/')
      await retry(async () => {
        expect(next.cliOutput).toContain(
          'Node.js worker processes could not connect to Turbopack'
        )
      })
      cliOutput = next.cliOutput
    } else {
      const result = await next.build({ env })
      expect(result.exitCode).toBe(1)
      cliOutput = result.cliOutput
    }

    expect(cliOutput).toContain(
      'Node.js worker processes could not connect to Turbopack'
    )
    // The issue is attributed to the file being transformed, and says which
    // transform was running.
    expect(cliOutput).toContain('./app/globals.css')
    expect(cliOutput).toContain('while evaluating loaders [postcss]')
    // The underlying reason reported by the child process.
    expect(cliOutput).toContain('connect EACCES: worker IPC denied by test')
    // The suggested workaround.
    expect(cliOutput).toContain(
      "experimental.turbopackPluginRuntimeStrategy: 'workerThreads'"
    )
    expect(cliOutput).toContain(
      'https://nextjs.org/docs/app/api-reference/config/next-config-js/turbopackPluginRuntimeStrategy'
    )

    // This is not a Turbopack bug, so don't present it as one.
    expect(cliOutput).not.toContain('TurbopackInternalError')
    expect(cliOutput).not.toContain('https://bugs.nextjs.org/')
    // Lines of the message must not be mistaken for stack frames.
    expect(cliOutput).not.toContain('at <unknown>')
  })
})
