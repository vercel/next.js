import type { ChildProcess } from 'node:child_process'
import { join } from 'node:path'
import { nextTestSetup } from 'e2e-utils'
import { fetchViaHTTP, findPort, killApp, retry } from 'next-test-utils'
import stripAnsi from 'strip-ansi'

// These tests start a local CLI subprocess and capture its stdout.
// @force-gate !deploy
describe('MCP startup output', () => {
  const { next } = nextTestSetup({ files: __dirname, skipStart: true })

  async function captureStartup(
    args: string[],
    check: (stdout: () => string) => Promise<void>
  ) {
    let child: ChildProcess | undefined
    let output = ''
    const exit = next.runCommand(args, {
      onStdout(message) {
        output += stripAnsi(message)
      },
      instance(process) {
        child = process
      },
    })

    try {
      await Promise.race([
        check(() => output),
        exit.then(() => {
          throw new Error('Next.js exited before the startup check completed')
        }),
      ])
    } finally {
      if (child) await killApp(child)
      await exit.catch(() => {})
    }
    return output
  }

  async function waitForPage(port: number) {
    // The Local line can print before the dev server loads its config.
    await retry(async () => {
      const response = await fetchViaHTTP(port, '/')
      expect(response.status).toBe(200)
    })
  }

  // @force-gate dev
  describe('next dev', () => {
    it.each(['http', 'https'])(
      'prints the MCP endpoint at the Local %s URL',
      async (protocol) => {
        const port = await findPort()
        const args = ['dev', next.testDir, '--port', String(port)]
        if (protocol === 'https') {
          const certificates = join(__dirname, '../../cli/certificates')
          args.push(
            '--experimental-https',
            '--experimental-https-key',
            join(certificates, 'localhost-key.pem'),
            '--experimental-https-cert',
            join(certificates, 'localhost.pem')
          )
        }

        await captureStartup(args, async (stdout) => {
          await retry(() => {
            const output = stdout()
            const local = output.match(/^- Local:\s*(\S+)$/m)?.[1]
            const mcp = output.match(/^- MCP:\s*(\S+)$/m)?.[1]
            expect(local).toBe(`${protocol}://localhost:${port}`)
            expect(mcp).toBe(`${local}/_next/mcp`)
          })
        })
      }
    )

    it('does not print the endpoint when MCP is disabled', async () => {
      await next.patchFile(
        'next.config.ts',
        'export default { experimental: { mcpServer: false } }',
        async () => {
          const port = await findPort()
          const output = await captureStartup(
            ['dev', next.testDir, '--port', String(port)],
            async () => waitForPage(port)
          )
          expect(output).not.toMatch(/^- MCP:/m)
        }
      )
    })
  })

  // @force-gate start
  it('does not print the endpoint in next start', async () => {
    await next.build()
    const port = await findPort()
    const output = await captureStartup(
      ['start', next.testDir, '--port', String(port)],
      async () => waitForPage(port)
    )
    expect(output).not.toMatch(/^- MCP:/m)
  })
})
