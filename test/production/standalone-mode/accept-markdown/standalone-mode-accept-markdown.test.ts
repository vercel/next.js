import { ChildProcess } from 'child_process'
import { nextTestSetup } from 'e2e-utils'
import fs from 'fs-extra'
import {
  fetchViaHTTP,
  findPort,
  initNextServerScript,
  killApp,
} from 'next-test-utils'
import { join } from 'path'

// Runs the standalone server from a directory containing only the standalone
// output, which is specific to self-hosting.
describe('standalone mode: experimental.acceptMarkdown', () => {
  let server: ChildProcess
  let appPort: number

  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
  })

  beforeAll(async () => {
    await next.build()

    await fs.move(
      join(next.testDir, '.next/standalone'),
      join(next.testDir, 'standalone')
    )
    await fs.copy(
      join(next.testDir, '.next/static'),
      join(next.testDir, 'standalone/.next/static')
    )
    for (const file of await fs.readdir(next.testDir)) {
      if (file !== 'standalone') {
        await fs.remove(join(next.testDir, file))
      }
    }

    appPort = await findPort()
    server = await initNextServerScript(
      join(next.testDir, 'standalone/server.js'),
      /- Local:/,
      { ...process.env, ...next.env, HOSTNAME: '::', PORT: '' + appPort }
    )
  })

  afterAll(async () => {
    if (server) {
      await killApp(server)
    }
  })

  it('serves negotiated and direct Markdown alternates', async () => {
    const negotiated = await fetchViaHTTP(appPort, '/static', undefined, {
      headers: { accept: 'text/markdown' },
    })
    expect(negotiated.status).toBe(200)
    expect(negotiated.headers.get('content-type')).toBe(
      'text/markdown; charset=utf-8'
    )
    expect(await negotiated.text()).toBe('# Standalone page\n')

    const direct = await fetchViaHTTP(appPort, '/static.md')
    expect(direct.status).toBe(200)
    expect(await direct.text()).toBe('# Standalone page\n')

    const html = await fetchViaHTTP(appPort, '/static')
    expect(html.headers.get('content-type')).toMatch(/text\/html/)
    expect(await html.text()).toContain('Standalone page')
  })
})
