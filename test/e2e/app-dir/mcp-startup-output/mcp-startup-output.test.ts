import type { ChildProcess } from 'node:child_process'
import http from 'node:http'
import os from 'node:os'
import { nextTestSetup } from 'e2e-utils'
import { fetchViaHTTP, findPort, killApp, retry } from 'next-test-utils'
import stripAnsi from 'strip-ansi'

function getNonLoopbackIPv4(): string | undefined {
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && !entry.internal) {
        return entry.address
      }
    }
  }
  return undefined
}

function postMcp(
  connectHost: string,
  port: number,
  hostHeader: string
): Promise<number> {
  const payload = JSON.stringify({
    jsonrpc: '2.0',
    id: 'loopback-check',
    method: 'tools/list',
    params: {},
  })
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: connectHost,
        port,
        path: '/_next/mcp',
        method: 'POST',
        headers: {
          Host: hostHeader,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'Content-Length': Buffer.byteLength(payload),
        },
      },
      (res) => {
        res.resume()
        res.on('end', () => resolve(res.statusCode ?? 0))
      }
    )
    req.on('error', reject)
    req.end(payload)
  })
}

// These tests start a local CLI subprocess and capture its stdout.
// @force-gate !deploy
describe('MCP endpoint of the dev server', () => {
  const { next } = nextTestSetup({ files: __dirname, skipStart: true })

  async function captureStartup(args: string[], check: () => Promise<void>) {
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
        check(),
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
    it('serves the MCP endpoint without printing it', async () => {
      const port = await findPort()
      const output = await captureStartup(
        ['dev', next.testDir, '--port', String(port)],
        async () => {
          await waitForPage(port)
          expect(await postMcp('localhost', port, `localhost:${port}`)).toBe(
            200
          )
        }
      )
      expect(output).toContain('- Local:')
      expect(output).not.toContain('MCP')
    })

    it('rejects non-loopback peers and non-loopback Host headers on /_next/mcp', async () => {
      const port = await findPort()
      await captureStartup(
        ['dev', next.testDir, '--hostname', '0.0.0.0', '--port', String(port)],
        async () => {
          await waitForPage(port)

          // Loopback peer with loopback Host succeeds
          expect(await postMcp('127.0.0.1', port, `127.0.0.1:${port}`)).toBe(
            200
          )

          // Loopback peer with DNS-rebound Host header is rejected
          expect(await postMcp('127.0.0.1', port, `evil.example:${port}`)).toBe(
            403
          )

          // Non-loopback peer is rejected even when spoofing Host: localhost
          const lanIp = getNonLoopbackIPv4()
          if (lanIp) {
            expect(await postMcp(lanIp, port, `localhost:${port}`)).toBe(403)
          }
        }
      )
    })
  })
})
