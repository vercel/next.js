import fs from 'fs'
import os from 'os'
import path from 'path'
import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

// Tests that Turbopack doesn't wait forever for a loader worker thread that
// exited. A `process.exit()` during a task is reported by the worker itself
// before it exits. An exit after the task is done can't be reported by the
// worker, so the pool learns about it from the worker's `exit` event.
// The fixture's `auto` strategy uses child processes on affected Node.js
// versions, and a child process exiting is handled separately.
// @force-gate turbopack
// @force-gate turbopackWorkerThreads
describe('turbopack worker thread exit', () => {
  // Outside the project, so that the signal files don't trigger compilations.
  // The loader creates it when it runs.
  const signalDir = path.join(
    os.tmpdir(),
    `turbopack-worker-thread-exit-${process.pid}-${Date.now()}`
  )
  const { next } = nextTestSetup({
    files: __dirname,
    env: {
      NODE_OPTIONS:
        `${process.env.NODE_OPTIONS ?? ''} --require ${JSON.stringify(path.join(__dirname, 'track-worker-exit.cjs'))}`.trim(),
      WORKER_EXIT_SIGNAL_DIR: signalDir,
    },
  })

  afterAll(() => {
    fs.rmSync(signalDir, { recursive: true, force: true })
  })

  function readSignal(name: string): string[] {
    const file = path.join(signalDir, name)
    return fs.existsSync(file)
      ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean)
      : []
  }

  it('fails a task whose worker thread exits, then recovers', async () => {
    const res = await next.fetch('/exit', {
      signal: AbortSignal.timeout(30_000),
    })
    expect(res.status).toBe(500)
    expect(next.cliOutput).toContain(
      'process.exit(0) was called in a Node.js worker thread'
    )
    expect(next.cliOutput).toContain(
      'Node.js worker thread exited while evaluating'
    )
    expect(next.cliOutput).not.toContain('Node.js subprocess crashed')

    // The next loader task runs on a healthy worker.
    await next.patchFile('exit.probe', 'recovered')
    await retry(async () => {
      expect((await next.render$('/exit'))('p').text()).toBe('recovered')
    }, 30_000)
  })

  it('does not reuse a worker thread that exited after its task', async () => {
    const res = await next.fetch('/exit-later', {
      signal: AbortSignal.timeout(30_000),
    })
    expect(res.status).toBe(200)
    expect(await res.text()).toContain('exit-later')

    // The task is done, so its worker is back in the pool. End that worker,
    // and wait until the main thread has handled its `exit` event.
    const served = readSignal('served')
    expect(served).not.toHaveLength(0)
    fs.writeFileSync(path.join(signalDir, 'exit-now'), '')
    await retry(async () => {
      expect(readSignal('exited')).toEqual(expect.arrayContaining(served))
    })

    // The next loader task in the same pool must not be sent to the dead
    // worker, which would never answer.
    const after = await next.fetch('/after-exit', {
      signal: AbortSignal.timeout(30_000),
    })
    expect(after.status).toBe(200)
    expect(await after.text()).toContain('after-exit')
  })
})
