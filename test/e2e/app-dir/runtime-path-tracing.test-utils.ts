import { cp, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  fetchViaHTTP,
  findPort,
  initNextServerScript,
  killApp,
} from 'next-test-utils'

export async function startStandalone(
  testDir: string,
  env: Record<string, string>
) {
  // No source files or parent node_modules are available to the relocated app.
  const directory = await mkdtemp(path.join(tmpdir(), 'next-tracing-'))
  try {
    await cp(path.join(testDir, '.next/standalone'), directory, {
      recursive: true,
      verbatimSymlinks: true,
    })
    const port = await findPort()
    const server = await initNextServerScript(
      path.join(directory, 'server.js'),
      /Ready in/,
      {
        ...process.env,
        ...env,
        PORT: String(port),
        HOSTNAME: '127.0.0.1',
      },
      undefined,
      { cwd: directory, shouldRejectOnError: true }
    )
    return {
      fetch: (url: string) => fetchViaHTTP(port, url),
      async stop() {
        try {
          await killApp(server)
        } finally {
          await rm(directory, { recursive: true, force: true })
        }
      },
    }
  } catch (error) {
    await rm(directory, { recursive: true, force: true })
    throw error
  }
}
