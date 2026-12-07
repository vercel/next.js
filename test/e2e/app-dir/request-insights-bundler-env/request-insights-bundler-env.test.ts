import { createServer } from 'http'
import type { AddressInfo } from 'net'
import { nextTestSetup } from 'e2e-utils'

const baseEnv = {
  IS_TURBOPACK_TEST: '',
  TURBOPACK: '',
  IS_WEBPACK_TEST: '',
  NEXT_RSPACK: '',
  NEXT_TEST_USE_RSPACK: '',
}

// cssChunking: "graph" is Turbopack-only, so loading next.config with the
// wrong bundler throws. That lets the test assert which bundler the Request
// Insights CLI selects when it discovers the running dev server.
describe('request insights bundler env', () => {
  const { next, skipped } = nextTestSetup({
    files: __dirname,
    skipDeployment: true,
    skipStart: true,
  })

  if (skipped) {
    return
  }

  async function runListCommand(args: string[]) {
    const server = createServer((_req, res) => {
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ requests: [] }))
    })

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve)
    })

    try {
      const address = server.address() as AddressInfo
      await next.patchFile(
        '.next/dev/lock',
        JSON.stringify({
          pid: process.pid,
          port: address.port,
          hostname: '127.0.0.1',
          appUrl: `http://127.0.0.1:${address.port}`,
          startedAt: Date.now(),
        })
      )

      return await next.runCommand(
        ['experimental-request-insights', 'list', ...args],
        { env: baseEnv }
      )
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()))
      })
    }
  }

  it('defaults to Turbopack, accepting Turbopack-only config', async () => {
    const { code, stderr, stdout } = await runListCommand([])
    expect(stderr + stdout).not.toMatch(/is only supported with Turbopack/)
    expect(code).toBe(0)
  })

  it('rejects Turbopack-only config when --webpack is passed', async () => {
    const { code, stderr, stdout } = await runListCommand(['--webpack'])
    expect(code).not.toBe(0)
    expect(stderr + stdout).toMatch(/cssChunking.*Turbopack/i)
  })
})
