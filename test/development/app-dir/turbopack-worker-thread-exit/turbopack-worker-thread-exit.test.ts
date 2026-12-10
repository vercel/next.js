import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

// Tests that Turbopack fails a loader task whose worker thread exits, instead
// of waiting for the worker forever, and that the next task gets a healthy
// worker. A `process.exit()` during a task is reported by the worker itself
// before it exits; exits that the worker can't report (e.g. while idle) are
// covered by the Rust unit tests in `turbopack-node`.
// Next.js falls back to child processes for `workerThreads` on affected
// Node.js versions, and a child process exiting is handled separately.
// @force-gate turbopack
// @force-gate turbopackWorkerThreads
describe('turbopack worker thread exit', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  it('fails a task whose worker thread exits, then recovers', async () => {
    const res = await next.fetch('/exit', {
      signal: AbortSignal.timeout(30_000),
    })
    expect(res.status).toBe(500)
    expect(next.cliOutput).toContain(
      'process.exit(0) was called in a Node.js worker thread'
    )

    // The next loader task runs on a healthy worker.
    await next.patchFile('exit.probe', 'recovered')
    await retry(async () => {
      expect((await next.render$('/exit'))('p').text()).toBe('recovered')
    }, 30_000)
  })
})
