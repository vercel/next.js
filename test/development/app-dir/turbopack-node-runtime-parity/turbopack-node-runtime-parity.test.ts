import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

// Runs the same webpack loader scenarios with both Turbopack plugin runtimes,
// so that they keep behaving the same. The loader in `probe-loader.js` reports
// which part of the loader API it exercised.
// @force-gate turbopack
describe.each([
  ['childProcesses', true],
  ['workerThreads', false],
] as const)(
  'turbopack-node-runtime-parity (%s)',
  (turbopackPluginRuntimeStrategy, isMainThread) => {
    const { next } = nextTestSetup({
      files: __dirname,
      env: {
        TEST_TURBOPACK_PLUGIN_RUNTIME_STRATEGY: turbopackPluginRuntimeStrategy,
      },
    })

    async function getResult(pathname: string) {
      const $ = await next.render$(pathname)
      return JSON.parse($('#result').text())
    }

    it('runs the loader in the configured runtime and answers its requests', async () => {
      expect(await getResult('/resolve')).toEqual({
        isMainThread,
        value: 'resolve',
        resolved: 'target.js',
      })
    })

    it('reports warnings that the loader emits', async () => {
      expect(await getResult('/warning')).toEqual({
        isMainThread,
        value: 'warning',
      })
      await retry(async () => {
        expect(next.cliOutput).toContain('probe-loader-warning-marker')
      })
    })

    it('rejects a request that fails, and lets the loader handle it', async () => {
      expect(await getResult('/missing')).toEqual({
        isMainThread,
        value: 'missing',
        resolved: 'not-found',
      })
    })

    it('recovers after the loader throws', async () => {
      expect(await getResult('/error')).toEqual({
        isMainThread,
        value: 'error-initial',
      })

      await next.patchFile(
        'probes/error.probe',
        JSON.stringify({ throw: 'probe-loader-error-marker' }),
        async () => {
          await retry(async () => {
            const res = await next.fetch('/error')
            expect(res.status).toBe(500)
            expect(await res.text()).toContain('probe-loader-error-marker')
          })

          await next.patchFile(
            'probes/error.probe',
            JSON.stringify({ value: 'error-recovered' }),
            async () => {
              await retry(async () => {
                expect(await getResult('/error')).toEqual({
                  isMainThread,
                  value: 'error-recovered',
                })
              })
            }
          )
        }
      )
    })

    it('evaluates the loader again after an edit', async () => {
      expect(await getResult('/edit')).toEqual({
        isMainThread,
        value: 'edit-initial',
      })

      await next.patchFile(
        'probes/edit.probe',
        JSON.stringify({ value: 'edit-changed' }),
        async () => {
          await retry(async () => {
            expect(await getResult('/edit')).toEqual({
              isMainThread,
              value: 'edit-changed',
            })
          })
        }
      )
    })
  }
)
