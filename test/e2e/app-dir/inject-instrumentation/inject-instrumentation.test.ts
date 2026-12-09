import { FileRef, nextTestSetup } from 'e2e-utils'
import glob from 'glob'
import { join, resolve } from 'path'
import { fixture } from './fixture'

describe('inject-instrumentation', () => {
  describe('injected package resolution', () => {
    const { next } = nextTestSetup({
      files: fixture('externals', {
        packages: new FileRef(join(__dirname, 'fixtures', 'packages')),
        'app/instrumentation-externals/route.ts': new FileRef(
          join(__dirname, 'fixtures', 'externals', 'route.ts')
        ),
      }),
      dependencies: {
        'external-instrumentation': 'file:./packages/external-instrumentation',
        'bundled-instrumentation': 'file:./packages/bundled-instrumentation',
      },
    })

    it('runs injected packages and filesystem entries', async () => {
      const result = await next
        .fetch('/instrumentation-externals')
        .then((res) => res.json())

      expect(result.packages).toEqual([
        {
          name: 'external-instrumentation',
          marker: 'external-instrumentation:register-implementation',
        },
        {
          name: 'bundled-instrumentation',
          marker: 'bundled-instrumentation:register-implementation',
        },
      ])
      expect(result.injected).toEqual(['first', 'second'])
    })

    // Deploy mode has no local build output; hook execution is asserted above.
    // @force-gate !deploy
    it('keeps the opted-out implementation out of emitted server bundles', async () => {
      await next.fetch('/instrumentation-externals')

      // Both bundlers emit Edge instrumentation even without an Edge route.
      // Only inspect the Node entry and chunks: Edge must bundle the packages.
      const files = glob.sync(
        '{instrumentation.js,chunks/**/*.js,vendor-chunks/**/*.js}',
        { cwd: join(next.testDir, next.distDir, 'server') }
      )
      expect(files.length).toBeGreaterThan(0)
      const bundles = (
        await Promise.all(
          files.map((file) => next.readFile(join(next.distDir, 'server', file)))
        )
      ).join('\n')

      expect(bundles).toContain(
        'bundled-instrumentation:register-implementation'
      )
      expect(bundles).not.toContain(
        'external-instrumentation:register-implementation'
      )
    })

    // NFT manifests are only available in local production builds.
    // @force-gate start
    it('traces the external instrumentation package', async () => {
      const trace = (await next.readJSON(
        join(next.distDir, 'server', 'instrumentation.js.nft.json')
      )) as { files: string[] }
      const traceDir = join(next.testDir, next.distDir, 'server')
      const tracedFiles = trace.files.map((file) =>
        resolve(traceDir, file).replace(/\\/g, '/')
      )

      expect(tracedFiles).toContainEqual(
        expect.stringMatching(
          /\/node_modules\/external-instrumentation\/init\.js$/
        )
      )
    })
  })
})
