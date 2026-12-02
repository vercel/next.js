import path from 'path'
import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

// Turbopack runs PostCSS in a Node.js side process that talks to the Rust
// process over a local TCP socket. When connecting to that local port is
// denied (e.g. a sandbox without a usable loopback interface), the build should
// fail with an actionable diagnostic rather than an internal compiler error.
// The preloads deny connections in a local child process, not a deployment.
// @force-gate !deploy
// @force-gate turbopack
describe('turbopack css node process connect failure', () => {
  const { next, isNextDev } = nextTestSetup({
    files: path.join(__dirname, 'fixture'),
    skipStart: true,
  })

  function preload(file: string) {
    return {
      NODE_OPTIONS: `--require "${path.join(next.testDir, file)}"`,
    }
  }

  function expectActionableIssue(cliOutput: string) {
    expect(cliOutput).toContain(
      'Node.js worker processes could not connect to Turbopack'
    )
    // The issue is attributed to the file being transformed, and says which
    // transform was running.
    expect(cliOutput).toContain('./app/globals.css')
    expect(cliOutput).toContain('while evaluating loaders [postcss]')
    // The suggested workaround, without naming config options from Turbopack.
    expect(cliOutput).toContain(
      'run this code in worker threads instead of child processes'
    )
    expect(cliOutput).toContain(
      'https://nextjs.org/docs/app/api-reference/config/next-config-js/turbopackPluginRuntimeStrategy'
    )
    expect(cliOutput).not.toContain('turbopackPluginRuntimeStrategy:')

    // This is not a Turbopack bug, so don't present it as one.
    expect(cliOutput).not.toContain('TurbopackInternalError')
    expect(cliOutput).not.toContain('https://bugs.nextjs.org/')
    // Lines of the message must not be mistaken for stack frames.
    expect(cliOutput).not.toContain('at <unknown>')
  }

  it('reports an actionable error when the CSS side process cannot use a local port', async () => {
    const env = preload('deny-local-port-connect.js')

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
      await next.stop()
    } else {
      const result = await next.build({ env })
      expect(result.exitCode).toBe(1)
      cliOutput = result.cliOutput
    }

    expectActionableIssue(cliOutput)
    expect(cliOutput).toContain('the child process was unable to connect')
    // The underlying reason reported by the child process.
    expect(cliOutput).toContain('connect ENETUNREACH 127.0.0.1')
    expect(cliOutput).toContain(
      'likely caused by a sandbox or firewall that blocks local connections'
    )
  })

  // Each attempt waits for the real 30 second connect timeout, and a timeout
  // is retried once, so only check this in a production build.
  // @force-gate start
  it('reports an actionable error when the CSS side process never connects', async () => {
    const start = Date.now()
    const result = await next.build({
      env: preload('never-connect-local-port.js'),
    })
    const elapsed = Date.now() - start

    expect(result.exitCode).toBe(1)
    expectActionableIssue(result.cliOutput)
    expect(result.cliOutput).toContain(
      'the child process did not connect in time'
    )
    expect(result.cliOutput).toContain(
      'timed out waiting for the Node.js process to connect'
    )
    // Two attempts of 30 seconds each, rather than ten.
    expect(elapsed).toBeLessThan(120_000)
  }, 180_000)
})
