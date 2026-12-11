import { nextTestSetup } from 'e2e-utils'
import { retry, waitFor } from 'next-test-utils'

// Tests that Turbopack doesn't wait forever for a loader worker thread that
// exited. A `process.exit()` during a task is reported by the worker itself
// before it exits. An exit after the task is done can't be reported by the
// worker, so the pool learns about it from the worker's `exit` event.
// The fixture's `auto` strategy uses child processes on affected Node.js
// versions, and a child process exiting is handled separately.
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

  it('does not reuse a worker thread that exited after its task', async () => {
    // The loader returns, then ends its worker thread shortly after.
    const res = await next.fetch('/exit-later', {
      signal: AbortSignal.timeout(30_000),
    })
    expect(res.status).toBe(200)
    expect(await res.text()).toContain('exit-later')
    await retry(async () => {
      expect(await next.hasFile('exited-later.marker')).toBe(true)
    })
    // Let the main thread receive the worker's `exit` event.
    await waitFor(1000)

    // The next loader task in the same pool must not be sent to the dead
    // worker, which would never answer.
    const after = await next.fetch('/after-exit', {
      signal: AbortSignal.timeout(30_000),
    })
    expect(after.status).toBe(200)
    expect(await after.text()).toContain('after-exit')
  })
})
