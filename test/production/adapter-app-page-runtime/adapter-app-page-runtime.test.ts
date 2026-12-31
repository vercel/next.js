import execa from 'execa'
import { nextTestSetup } from 'e2e-utils'
import type { NextAdapter } from 'next'

describe('adapter-app-page-runtime', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
  })

  it('loads an App Router page output without requiring next/setup-node-env first', async () => {
    await next.build()

    const { outputs }: Parameters<NextAdapter['onBuildComplete']>[0] =
      await next.readJSON('build-complete.json')
    const pageOutput = outputs.appPages.find(
      (output) => output.pathname === '/dynamic'
    )

    expect(pageOutput).toBeDefined()

    // Loading the entry patches `console` with wrappers that use the async
    // storages. If those were created before `AsyncLocalStorage` was set up,
    // the first log after loading throws.
    const { stdout } = await execa(
      process.execPath,
      [
        '-e',
        `const mod = require(${JSON.stringify(pageOutput!.filePath)}); console.log(typeof mod.handler)`,
      ],
      { cwd: next.testDir, env: { ...process.env, NODE_ENV: 'production' } }
    )

    expect(stdout).toContain('function')
  })
})
