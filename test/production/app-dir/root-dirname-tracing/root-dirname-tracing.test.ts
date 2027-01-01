import path from 'path'
import { nextTestSetup } from 'e2e-utils'

// The test directory is the root of the traced filesystem (the
// outputFileTracingRoot), with the Next.js app in `web/`. A module directly in
// that root lists `__dirname`, i.e. the root directory itself, so its files
// have to be part of the trace.
//
// This inspects the build output (`.nft.json`), so it is a production test.
// Turbopack-specific: webpack traces with nft and doesn't expand dynamic paths
// over the file system the same way.
// @force-gate turbopack
describe('root-dirname-tracing', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
  })

  it('traces the root directory listed from a module in the root', async () => {
    const { exitCode } = await next.runCommand(['build'], {
      cwd: path.join(next.testDir, 'web'),
    })
    expect(exitCode).toBe(0)

    const traceDirectory = path.join(
      next.testDir,
      'web/.next/server/app/api/list-root'
    )
    const trace: { files: string[] } = JSON.parse(
      await next.readFile(
        'web/.next/server/app/api/list-root/route.js.nft.json'
      )
    )
    // Listing the root traces everything below it, including the
    // dependencies. Leave those out to keep failures readable.
    const tracedFixtureFiles = trace.files
      .filter((file) => !file.includes('/node_modules/'))
      .map((file) =>
        path
          .relative(next.testDir, path.join(traceDirectory, file))
          .replaceAll(path.sep, '/')
      )
    expect(tracedFixtureFiles).toContain('root-asset.txt')
  })
})
