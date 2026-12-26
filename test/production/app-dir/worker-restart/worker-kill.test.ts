import { FileRef, nextTestSetup } from 'e2e-utils'
import { join } from 'path'

// Windows reports SIGKILL as exit code 1 rather than a signal.
const workerKillMessage =
  process.platform === 'win32'
    ? 'Next.js static worker exited with code: 1 and signal: null'
    : 'Next.js static worker exited with code: null and signal: SIGKILL'

describe('worker-restart', () => {
  describe('worker-kill', () => {
    const { next } = nextTestSetup({
      files: __dirname + '/fixtures/worker-kill',
      skipStart: true,
    })

    it('should fail the build if a worker process is killed', async () => {
      const { cliOutput, exitCode } = await next.build()
      expect(exitCode).toBe(1)
      expect(cliOutput).toContain(workerKillMessage)
    })
  })

  describe('with experimental.staticGenerationAdaptive', () => {
    describe.each([
      ['child processes', false],
      ['worker threads', true],
    ])('worker-kill (%s)', (_name, workerThreads) => {
      const { next } = nextTestSetup({
        // The fixture's own next.config.js is replaced by `nextConfig`.
        files: {
          app: new FileRef(join(__dirname, 'fixtures/worker-kill/app')),
        },
        skipStart: true,
        nextConfig: {
          experimental: {
            staticGenerationAdaptive: true,
            cpus: 1,
            workerThreads,
          },
        },
      })

      it('should retry a page that kills its worker, then fail the build', async () => {
        const { cliOutput, exitCode } = await next.build()
        expect(exitCode).not.toBe(0)
        if (!workerThreads) {
          expect(cliOutput.split(workerKillMessage)).toHaveLength(4)
        }
        expect(cliOutput).toContain(
          'Static generation failed: rendering "/bad-page" crashed the build worker 3 times.'
        )
        expect(cliOutput.split('worker-kill page stdout')).toHaveLength(4)
        expect(cliOutput.split('worker-kill page stderr')).toHaveLength(4)
        expect(cliOutput).not.toContain('Worker is ended')
      })
    })
  })
})
