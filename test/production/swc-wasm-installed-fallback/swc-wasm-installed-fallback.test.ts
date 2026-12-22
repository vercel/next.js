import execa from 'execa'
import { nextTestSetup } from 'e2e-utils'

describe('swc-wasm-installed-fallback', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
  })

  it('uses the installed WASM package when native SWC fails to load', async () => {
    // Run in a child process so that `next` and the WASM package resolve from
    // the isolated install, and the blocked native loads don't affect Jest.
    const { stdout } = await execa('node', ['load-bindings.js'], {
      cwd: next.testDir,
      stderr: 'inherit',
    })

    expect(JSON.parse(stdout.trim().split('\n').pop()!)).toEqual({
      isWasm: true,
      output: { code: 'installed @next/swc-wasm-nodejs' },
      downloadedFiles: [],
    })
  })
})
