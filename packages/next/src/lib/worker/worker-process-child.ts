/**
 * Child-process entry point for the worker pool.
 *
 * This file is loaded by `child_process.fork()`, or spawned by the fork server
 * (see `fork-server.ts`), which sets up the same Node IPC channel. It creates a
 * transport that uses `process.send()` / `process.on('message')` and delegates
 * all protocol handling to `createMessageHandler` from the shared module.
 */
import { FORK_SERVER_WORKER_ENV, type ChildMessage } from './types'
import {
  createMessageHandler,
  type ChildTransport,
} from './worker-child-common'
import { applyOomScoreAdj, WORKER_OOM_SCORE_ADJ_ENV } from './oom-score'

// The parent may opt this pool's workers into the OOM killer bias. Remove the
// variable so pools or processes this worker starts don't inherit the opt-in.
applyOomScoreAdj(process.env[WORKER_OOM_SCORE_ADJ_ENV] === '1')
delete process.env[WORKER_OOM_SCORE_ADJ_ENV]

let disconnected = false

// A forked worker is a child of the main process. A worker spawned by the fork
// server isn't (its parent is the fork server's helper), so make sure it can't
// outlive the main process: exit when the main process goes away and closes
// the IPC channel, even if leftover handles would keep it alive.
if (process.env[FORK_SERVER_WORKER_ENV]) {
  // Don't pass this on to processes spawned by user code.
  delete process.env[FORK_SERVER_WORKER_ENV]
  process.on('disconnect', () => {
    if (!disconnected) process.exit(0)
  })
}

const transport: ChildTransport = {
  send(message: unknown[]): void {
    // Silently drop messages after disconnect. This can happen when an async
    // operation in the worker completes after the parent has sent END and the
    // IPC channel has been closed — attempting process.send() in that state
    // throws ERR_IPC_CHANNEL_CLOSED and pollutes the build output.
    if (disconnected) return
    if (!process.send) {
      throw new Error('Child can only be used on a forked process')
    }
    // IPC uses JSON serialization: functions and symbols are dropped, but
    // e.g. a BigInt or circular data throws. The shared message handler turns
    // that into an error for the affected call.
    process.send(message)
  },
  disconnect(): void {
    disconnected = true
    process.removeListener('message', listener)
    // Close the IPC channel, then exit right away (teardown has already run).
    // Waiting for a natural exit could take until the parent's force-kill
    // timeout, because leftover ref'd handles (timers, sockets, possibly from
    // user code) keep the process alive. process.exit() still runs 'exit'
    // handlers, so e.g. CPU profiles are saved.
    process.disconnect()
    // stdout/stderr are pipes to the parent, and pipe writes are asynchronous
    // on POSIX: exiting immediately would drop output that is still queued
    // (e.g. the last diagnostics written during teardown). An empty write's
    // callback runs once all earlier writes have been flushed. If the parent
    // stops reading, its force-kill timeout still bounds this.
    let pending = 2
    const exitWhenFlushed = () => {
      if (--pending === 0) process.exit(0)
    }
    process.stdout.write('', exitWhenFlushed)
    process.stderr.write('', exitWhenFlushed)
  },
}

const listener = createMessageHandler(transport)

process.on('message', listener as (message: ChildMessage) => void)
