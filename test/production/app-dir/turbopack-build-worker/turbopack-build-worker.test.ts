import { nextTestSetup } from 'e2e-utils'
import { readdir, readFile, remove } from 'fs-extra'
import { join } from 'path'

interface TraceEvent {
  name: string
  id: number
  parentId?: number
}

function getAncestorNames(events: TraceEvent[], event: TraceEvent): string[] {
  const byId = new Map(events.map((e) => [e.id, e]))
  const names: string[] = []
  let parent = byId.get(event.parentId!)
  // Bounded, so a cycle fails the assertion instead of hanging the test.
  while (parent && names.length < events.length) {
    names.push(parent.name)
    parent = byId.get(parent.parentId!)
  }
  return names
}

// `experimental.turbopackBuildWorker` only applies to Turbopack builds. This
// tests how the local `next build` process runs the compilation, which a
// deployment doesn't expose.
// @force-gate turbopack
describe('turbopack-build-worker', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
    // The fixture sets `deploymentId` in the config, which must not be
    // overridden by the test's `NEXT_DEPLOYMENT_ID` (see next.config.ts).
    disableAutoSkewProtection: true,
  })

  async function readTrace(file = '.next/trace'): Promise<TraceEvent[]> {
    const content = await readFile(join(next.testDir, file), 'utf8')
    return content
      .split('\n')
      .filter(Boolean)
      .flatMap((line) => JSON.parse(line) as TraceEvent[])
  }

  function findEvent(events: TraceEvent[], name: string): TraceEvent {
    const event = events.find((e) => e.name === name)
    expect(event).toBeDefined()
    return event!
  }

  describe('successful build', () => {
    beforeAll(async () => {
      await next.remove('.config-evaluations')
      const { exitCode, cliOutput } = await next.build()
      if (exitCode !== 0) {
        throw new Error(`next build failed with ${exitCode}:\n${cliOutput}`)
      }
      await next.start({ skipBuild: true })
    })
    afterAll(() => next.stop())

    it('should serve the compiled app', async () => {
      const $ = await next.render$('/')
      expect($('#hello').text()).toBe('hello world')
    })

    it('should not evaluate the config in the build worker', async () => {
      const evaluations = (await next.readFile('.config-evaluations'))
        .split('\n')
        .filter(Boolean)
      expect(evaluations).toContain('main')
      expect(evaluations).not.toContain('build-worker')
    })

    it('should run Node.js plugins of the compilation with the environment of the main process', async () => {
      // See env-loader.js: `NEXT_DEPLOYMENT_ID` is set by `next build` from the
      // config, not by the test.
      const $ = await next.render$('/')
      expect($('#deployment-id').text()).toBe('turbopack-build-worker')
    })

    it('should record the build worker spans in the build trace', async () => {
      const events = await readTrace()
      // Span ids from the build worker must not collide with the parent's.
      expect(new Set(events.map((e) => e.id)).size).toBe(events.length)

      const ancestors = (name: string) =>
        getAncestorNames(events, findEvent(events, name))

      expect(ancestors('run-turbopack')).toEqual(['next-build'])
      expect(ancestors('turbopack-build-worker')).toContain('next-build')
      // Persistence happens during shutdown, so this is only present when the
      // build waited for the worker to finish persisting before ending it.
      expect(ancestors('turbopack-persistence')).toEqual(
        expect.arrayContaining(['turbopack-build-worker', 'next-build'])
      )
    })

    it('should keep the parents of the build worker spans in the filtered build trace', async () => {
      const events = await readTrace('.next/trace-build')
      const ids = new Set(events.map((e) => e.id))
      expect(
        events.filter((e) => e.parentId !== undefined && !ids.has(e.parentId))
      ).toEqual([])
      expect(
        getAncestorNames(events, findEvent(events, 'turbopack-persistence'))
      ).toEqual(
        expect.arrayContaining(['turbopack-build-worker', 'next-build'])
      )
    })

    it('should persist the Turbopack cache for the next build', async () => {
      const cacheDir = join(next.testDir, '.next/cache/turbopack')
      expect((await readdir(cacheDir)).length).toBeGreaterThan(0)

      await next.stop()
      const { exitCode } = await next.build()
      expect(exitCode).toBe(0)
      await next.start({ skipBuild: true })
      const $ = await next.render$('/')
      expect($('#hello').text()).toBe('hello world')
    })
  })

  describe('with the workerThreads plugin runtime', () => {
    afterEach(() => next.stop())

    it('should run Node.js plugins of the compilation with the environment of the main process', async () => {
      // Plugins running in worker threads inherit the environment of the
      // process hosting Turbopack, i.e. the build worker, instead of receiving
      // the project's environment. So this checks that the worker is spawned
      // after the main process set the environment. `workerThreads` avoids
      // falling back to child processes on some Node.js versions.
      await next.patchFile(
        'next.config.ts',
        (content) =>
          content!.replace(
            'turbopackBuildWorker: true,',
            "turbopackBuildWorker: true,\n    turbopackPluginRuntimeStrategy: 'workerThreads',"
          ),
        async () => {
          const { exitCode, cliOutput } = await next.build()
          if (exitCode !== 0) {
            throw new Error(`next build failed with ${exitCode}:\n${cliOutput}`)
          }
          await next.start({ skipBuild: true })
          const $ = await next.render$('/')
          expect($('#deployment-id').text()).toBe('turbopack-build-worker')
        }
      )
    })

    it('should run Node.js plugins with the static environment set in compile mode', async () => {
      // Compile mode doesn't inline `env` from the config later, so it sets it
      // in `process.env` before compiling. Plugins in worker threads only see
      // it when the worker starts after that.
      await next.patchFile(
        'next.config.ts',
        (content) =>
          content!.replace(
            'turbopackBuildWorker: true,',
            `turbopackBuildWorker: true,
    turbopackPluginRuntimeStrategy: 'workerThreads',
  },
  env: {
    TURBOPACK_BUILD_WORKER_COMPILE_ENV: 'from-next-config',`
          ),
        () =>
          next
            .patchFile('app/compile-env.probe', 'required\n', async () => {
              const { exitCode, cliOutput } = await next.build({
                args: ['--experimental-build-mode', 'compile'],
              })
              expect(cliOutput).not.toContain('missing compile-mode env')
              expect(exitCode).toBe(0)
            })
            .then(() => {})
      )
    })
  })

  describe('with debugger options in NODE_OPTIONS', () => {
    afterEach(() => next.stop())

    it('should not open an inspector in Node.js plugins of the compilation', async () => {
      // The config adds an inspector to NODE_OPTIONS after the CLI started, so
      // the main process doesn't listen. Node.js processes started for the
      // compilation must not open one either. `childProcesses` makes the
      // plugins run in such processes; worker threads don't start a new
      // Node.js process.
      await next.patchFile(
        'next.config.ts',
        (content) =>
          `process.env.NODE_OPTIONS = \`\${process.env.NODE_OPTIONS ?? ''} --inspect=127.0.0.1:0\`\n${content!.replace(
            'turbopackBuildWorker: true,',
            "turbopackBuildWorker: true,\n    turbopackPluginRuntimeStrategy: 'childProcesses',"
          )}`,
        async () => {
          const { exitCode, cliOutput } = await next.build()
          if (exitCode !== 0) {
            throw new Error(`next build failed with ${exitCode}:\n${cliOutput}`)
          }
          await next.start({ skipBuild: true })
          const $ = await next.render$('/')
          expect($('#loader-inspector').text()).toBe('closed')
        }
      )
    })
  })

  describe('failing builds', () => {
    afterEach(async () => {
      await next.stop()
    })

    it('should report compile errors the same way as an in-process build', async () => {
      await next.patchFile(
        'app/broken/page.tsx',
        'export default function Page() { return <div> }\n',
        async () => {
          const withWorker = await next.build()
          expect(withWorker.exitCode).not.toBe(0)

          let withoutWorker: Awaited<ReturnType<typeof next.build>>
          await next.patchFile(
            'next.config.ts',
            (content) =>
              content!.replace(
                'turbopackBuildWorker: true',
                'turbopackBuildWorker: false'
              ),
            async () => {
              withoutWorker = await next.build()
            }
          )
          expect(withoutWorker!.exitCode).not.toBe(0)

          const errorSummary = (cliOutput: string) => {
            const start = cliOutput.indexOf('Turbopack build failed with')
            expect(start).toBeGreaterThan(-1)
            // The message and code frame, without the stack trace, which
            // naturally differs between the two.
            return cliOutput
              .slice(start)
              .split('\n')
              .filter((line) => !/^\s+at /.test(line))
              .join('\n')
              .replace(/\\/g, '/')
              .trim()
          }
          expect(errorSummary(withWorker.cliOutput)).toBe(
            errorSummary(withoutWorker!.cliOutput)
          )
          expect(errorSummary(withWorker.cliOutput)).toContain(
            'app/broken/page.tsx'
          )
        }
      )
    })

    it('should exit when the build fails before compiling', async () => {
      await remove(join(next.testDir, '.next-profiles'))
      // `rewrites` runs after the build worker has been spawned, but before
      // the compilation starts. The worker must not keep the build process
      // alive.
      await next.patchFile(
        'next.config.ts',
        (content) =>
          content!.replace(
            'const nextConfig: NextConfig = {',
            `const nextConfig: NextConfig = {
  rewrites: async () => {
    throw new Error('build-worker-pre-compile-failure')
  },`
          ),
        async () => {
          const { exitCode, cliOutput } = await next.build({
            env: { NEXT_CPU_PROF: '1' },
          })
          expect(exitCode).not.toBe(0)
          expect(cliOutput).toContain('build-worker-pre-compile-failure')

          // The build worker only writes its CPU profile when it is shut down
          // normally, so this shows that it was running and was ended.
          const profiles = await readdir(join(next.testDir, '.next-profiles'))
          expect(
            profiles.some((file) => file.startsWith('build-turbopack-'))
          ).toBe(true)
        }
      )
    })

    it('should persist the cache when the build fails after compiling', async () => {
      // Prerendering this page fails during static generation, while (or
      // after) the build worker persists the Turbopack cache. With
      // `prerenderEarlyExit: false` the error is reported by `build()` rather
      // than by exiting the process from the static worker.
      await next.patchFile(
        'next.config.ts',
        (content) =>
          content!.replace(
            'turbopackBuildWorker: true,',
            'turbopackBuildWorker: true,\n    prerenderEarlyExit: false,'
          ),
        () =>
          next
            .patchFile(
              'app/prerender-error/page.tsx',
              `export default function Page(): never {
  throw new Error('build-worker-prerender-failure')
}
`,
              async () => {
                const { exitCode, cliOutput } = await next.build()
                expect(exitCode).not.toBe(0)
                expect(cliOutput).toContain('build-worker-prerender-failure')

                // Only recorded once the worker finished persisting, which the
                // failing build must wait for before ending the worker.
                const events = await readTrace()
                expect(
                  getAncestorNames(
                    events,
                    findEvent(events, 'turbopack-persistence')
                  )
                ).toContain('turbopack-build-worker')
              }
            )
            .then(() => {})
      )
    })
  })
})
