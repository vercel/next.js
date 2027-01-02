import { nextTestSetup } from 'e2e-utils'
import {
  fetchViaHTTP,
  findPort,
  initNextServerScript,
  killApp,
} from 'next-test-utils'
import fs from 'fs/promises'
import { join } from 'path'

describe('standalone mode: large config', () => {
  const { next, skipped } = nextTestSetup({
    files: __dirname,
    skipStart: true,
    skipDeployment: true,
  })

  if (skipped) {
    return
  }

  let server
  let appPort

  beforeAll(async () => {
    await next.build()
    // Without the config from server.js, Next.js would look for the nearest
    // next.config.js. Make that an empty one, so the fallback is noticeable.
    await fs.writeFile(
      join(next.testDir, '.next/standalone/next.config.js'),
      'module.exports = {}'
    )
    appPort = await findPort()
    server = await initNextServerScript(
      join(next.testDir, '.next/standalone/server.js'),
      /- Local:/,
      {
        ...process.env,
        HOSTNAME: '::',
        PORT: appPort,
      },
      undefined,
      { cwd: next.testDir }
    )
  })

  afterAll(async () => {
    if (server) {
      await killApp(server)
    }
  })

  it('keeps the serialized config out of the environment', async () => {
    const res = await fetchViaHTTP(appPort, '/spawn')
    const body = await res.json()
    expect(body.envLength).toBeLessThan(100)
  })

  it('lets the app spawn child processes', async () => {
    const res = await fetchViaHTTP(appPort, '/spawn')
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ ok: true, output: 'spawned' })
  })

  it('still loads the build-time config', async () => {
    const res = await fetchViaHTTP(appPort, '/', undefined, {
      headers: { 'accept-encoding': 'gzip' },
    })
    expect(res.status).toBe(200)
    expect(await res.text()).toContain('large config')
    // next.config.js turns compression off. It is on by default.
    expect(res.headers.get('content-encoding')).toBeNull()
  })
})
