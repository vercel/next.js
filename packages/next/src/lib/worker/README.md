# Worker Pool

Custom worker pool implementation for Next.js, replacing `jest-worker`.

## Key Features

- **Lazy spawning**: Workers are created on-demand when jobs are dispatched, not at construction time
- **Dynamic scaling**: Worker count grows as concurrent jobs increase, up to `maxWorkers`. Workers are never scaled down — once spawned, a worker persists until the pool is shut down.
- **Per-worker concurrency**: Configurable concurrent calls per worker via `concurrencyPerWorker`
- **Boot throttling**: `maxBootingWorkers` limits how many workers start concurrently, preventing resource contention when many tasks arrive at once
- **Fault recovery**: Workers that exit unexpectedly are removed from the pool, and new workers are spawned for queued tasks. A worker that exits (or times out) before READY has no calls yet, so the calls waiting for it stay queued; after 3 such failures in a row the pool stops replacing them, and the queued calls are rejected with `WorkerExitError` once no worker is left (a healthy worker still serves them). A worker whose module fails to load, or whose process emits an `'error'` event (e.g. a failed spawn), is removed and terminated without a respawn; queued tasks keep waiting for the remaining workers and are rejected only once no worker is left. The high-level `Worker` class supports `maxRetries` to automatically re-dispatch failed calls.
- **Individual worker restart**: Hung or failed workers are restarted without affecting others
- **Fork server**: Child processes can optionally be spawned through a small helper process instead of forking the (potentially very large) current process

## Architecture

```
Worker (high-level wrapper, index.ts)
  ├── Handles: timeout/restart, activity tracking, NODE_OPTIONS, color propagation
  ├── Exposes: named methods from worker modules (e.g. isPageStatic, exportPages)
  └── WorkerPool (low-level pool, worker-pool.ts)
        ├── WorkerHandle — uniform abstraction over ChildProcess / ForkServerWorkerProcess / NodeWorker
        ├── Handles: process lifecycle, lazy spawning, task queue, message routing
        ├── ChildProcess mode: fork(worker-process-child.js), or spawned by a ForkServer
        └── WorkerThread mode: new Worker(worker-thread-child.js)

worker-child-common.ts   — shared protocol logic (ChildTransport + createMessageHandler)
worker-process-child.ts  — child_process entry: thin wrapper using process.send/on('message') (forked, or spawned by the fork server)
worker-thread-child.ts   — worker_threads entry: thin wrapper using parentPort
fork-server.ts           — ForkServer (main process side) and ForkServerWorkerProcess
fork-server-child.ts     — fork server helper process entry
json-line-channel.ts     — main-process side of Node's IPC wire format (newline-delimited JSON) for fork server workers
types.ts                 — shared message type constants and TypeScript types
```

## Message Protocol

Communication between parent and child uses arrays sent over IPC (child_process) or postMessage (worker_threads).

### Parent → Child

| Message    | Format                             |
| ---------- | ---------------------------------- |
| INITIALIZE | `[0, workerPath, setupArgs]`       |
| CALL       | `[1, requestId, methodName, args]` |
| END        | `[2]`                              |

### Child → Parent

| Message      | Format                                                          |
| ------------ | --------------------------------------------------------------- |
| OK           | `[0, requestId, result]`                                        |
| CLIENT_ERROR | `[1, requestId, errorName, message, stack, properties, cause?]` |
| SETUP_ERROR  | `[2, errorName, message, stack]`                                |
| CUSTOM       | `[3, payload]`                                                  |
| READY        | `[4]`                                                           |
| LOAD_ERROR   | `[5, errorName, message, stack]`                                |

Each CALL gets a unique `requestId` so responses can be correlated, enabling multiple concurrent calls per worker. The READY message is sent once per worker after the module is loaded and optional `setup()` completes, signaling the worker is fully initialized. If `setup()` fails, READY is not sent; the SETUP_ERROR handler frees the booting slot instead and the worker keeps serving calls, since its module is loaded.

When a call throws, the pool recreates the error from CLIENT_ERROR, using the named global constructor (e.g. `TypeError`) when there is one, the original message and stack, the error's enumerable properties (e.g. `code`, `digest`), and its `cause` (nested up to 5 levels; recreated the same way, or the value itself for a non-error cause) as a non-enumerable property, like `new Error(message, { cause })`. A thrown non-object value (e.g. a string) is passed through as-is. Errors from CLIENT_ERROR, SETUP_ERROR and LOAD_ERROR also have a jest-worker compatible `type` property (the name of the constructor in the worker), which is non-enumerable so it doesn't show up when the error is printed. When the properties or the cause can't be read or serialized (e.g. a throwing getter), the cause is dropped first, then the properties.

If loading the module itself fails (`require()` throws), the child sends LOAD_ERROR instead. That worker can't serve any call, so the pool fails its in-flight calls with `Error when loading worker module: <message>`, then removes the worker from the pool and terminates it. Queued calls fail with the same error if that was the last worker; otherwise they wait for the remaining workers. This exit is expected: it isn't reported via `onWorkerExit` and doesn't trigger a respawn. The next `dispatch()` spawns a fresh worker.

## Fork Server

`child_process.fork()` forks the calling process. When the caller holds a large heap (e.g. `next build` after Turbopack compiled in-process), every fork copies and later tears down its page tables, and the copy-on-write faults and TLB shootdowns it causes slow down the caller's other threads (e.g. Turbopack persisting its cache).

A `ForkServer` (`ForkServer.start()`) is a small helper process, started while the caller is still small. A pool created with `forkServer` asks it to spawn the child-process workers:

- The helper spawns `worker-process-child.js` with stdout, stderr and a message pipe (fd 3), and hands the parent ends of those pipes to the main process (IPC handle passing). The main process then talks to the worker directly; nothing is relayed. The helper only reports when workers exit.
- In the worker, Node sets up its regular IPC channel on the message pipe (`NODE_CHANNEL_FD`, as `fork()` does), so `process.send()`, `process.on('message')`, `process.disconnect()` etc. work as in a forked worker (e.g. per-page activity in `export/worker.ts`). The main process speaks the same wire format on its end: newline-delimited JSON, Node's default `'json'` serialization. Only messages are supported on that channel; sending handles (sockets, servers) to the main process isn't (the pool never does).
- A worker's exit is reported after its message pipe closed (bounded by a timeout), so messages written right before exiting are not lost.
- Its stdout/stderr behave like a forked worker's for the shutdown output wait: they end once everything from the worker's pipes was read (or a pipe errored or closed), and right away if the pipes never arrived (the worker failed to spawn or was lost before). `unref()` on them unrefs the underlying pipe.
- The helper never keeps the main process alive while no workers are running, and exits when the main process disconnects. Workers it spawned exit when the main process goes away (their IPC channel closes), since they aren't its children.
- If the helper is lost, workers it hadn't started yet are forked from the main process instead, and workers it started are terminated and reported as crashed (the pool replaces them by forking). Workers the fork server terminates itself, for this reason or because their message pipe failed, are marked (`killedByForkServer`), so the pool doesn't treat them as terminated externally (`onExternalKill`, `killedByPool: true`). If sending the signal after a message pipe failure fails (e.g. the worker is already gone), the worker isn't marked. `shutdown()` stops the helper; shut down the pools using it first.
- Not available on Windows (`ForkServer.start()` returns `undefined`, and callers fork as usual).

`next build` uses it for the static workers with Turbopack (see `build/index.ts`).

## Usage

### High-level (Worker class)

Used by build, export, type-check, and dev server:

```typescript
import { Worker } from '../lib/worker'

const worker = new Worker(require.resolve('./my-worker'), {
  exposedMethods: ['doWork'],
  maxWorkers: 4,
})

const result = await (worker as any).doWork(args)
await worker.shutdown()
```

### Low-level (WorkerPool class)

Direct pool access for custom scheduling:

```typescript
import { WorkerPool } from '../lib/worker'

const pool = new WorkerPool({
  workerPath: require.resolve('./my-worker'),
  maxWorkers: 4,
  concurrencyPerWorker: 2,
})

const result = await pool.dispatch('doWork', [args])
await pool.shutdown()
```

## Worker Module Contract

Worker modules export functions that can be called from the parent:

```typescript
// Required: methods to expose
export async function doWork(args: any): Promise<any> { ... }

// Optional: called once before first method invocation (sync or async)
export function setup(...setupArgs: unknown[]): void | Promise<void> { ... }

// Optional: called on END message (sync or async)
export function teardown(): void | Promise<void> { ... }
```

The `setupArgs` are provided via `WorkerPoolOptions.setupArgs`. READY is sent after `setup()` completes (or after module load if there is no `setup`).

On END, the child runs `teardown()` (if exported) and then exits with `process.exit(0)`, for both child processes and worker threads. It doesn't wait for leftover timers or sockets, so graceful shutdown doesn't have to wait for the force-kill timeout. `process.on('exit')` handlers still run (e.g. CPU profile saving). A child process first waits for its stdout/stderr to flush, because pipe writes are asynchronous on POSIX and would otherwise be cut off by the exit.

A worker's `'exit'` event can fire before its last stdout/stderr chunks are read. `WorkerPool.shutdown()` therefore also waits for each worker's stdout/stderr to end before it ends the merged streams, so final diagnostics aren't lost. This wait is bounded by the same delay as the force-kill (5s, or 60s with `NEXT_CPU_PROF`). If a stream is still open after that (e.g. a grandchild process inherited the pipe), it is detached, its later output is discarded, and it no longer keeps the parent process alive.

## Options

### WorkerPool Options

| Option                 | Type       | Default            | Description                                                                                                                                                                                                                                                                                                                                 |
| ---------------------- | ---------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `workerPath`           | string     | required           | Absolute path to worker module                                                                                                                                                                                                                                                                                                              |
| `maxWorkers`           | number     | required           | Maximum worker processes/threads                                                                                                                                                                                                                                                                                                            |
| `concurrencyPerWorker` | number     | 1                  | Max concurrent calls per worker                                                                                                                                                                                                                                                                                                             |
| `enableWorkerThreads`  | boolean    | false              | Use worker_threads instead of child_process                                                                                                                                                                                                                                                                                                 |
| `sanitizeArgs`         | boolean    | true               | worker_threads only: JSON round-trip call args (strips functions like child_process does). Set `false` to keep structured clone semantics, e.g. for `SharedArrayBuffer` or typed arrays                                                                                                                                                     |
| `forkOptions.env`      | object     | {}                 | Environment variables for child processes                                                                                                                                                                                                                                                                                                   |
| `onExternalKill`       | function   | undefined          | `({ code, signal, methods }) => Promise \| undefined`, called synchronously when a worker exits with SIGKILL the pool didn't send, with the methods it was running. Returning a promise holds back queued and new calls (no dispatch, no spawning) until it settles                                                                         |
| `forkOptions.execArgv` | string[]   | []                 | Node.js CLI flags for child processes and worker threads. Child processes default to `process.execArgv` minus debugger flags. For threads, see `inheritedExecArgv`                                                                                                                                                                          |
| `inheritedExecArgv`    | string[]   | []                 | Leading part of `forkOptions.execArgv` inherited from the parent. Threads inherit the parent's flags (`execArgv: undefined`) when nothing was removed or requested. If a thread rejects only inherited flags (V8/per-process flags, which apply process-wide), it is created once more without them; any other rejection fails the dispatch |
| `forkServer`           | ForkServer | undefined          | child_process only: spawn workers through this fork server while it is available, instead of forking the current process (see [Fork Server](#fork-server))                                                                                                                                                                                  |
| `setupArgs`            | unknown[]  | []                 | Arguments for worker `setup()` function                                                                                                                                                                                                                                                                                                     |
| `maxBootingWorkers`    | number     | ceil(maxWorkers/4) | Max workers starting up concurrently (must be >= 1). A worker is "booting" from spawn until it sends READY after module load + setup().                                                                                                                                                                                                     |
| `timeout`              | number     | undefined          | Per-worker inactivity timeout in ms. Workers with in-flight requests that don't report activity within this window are killed and replaced individually.                                                                                                                                                                                    |
| `onActivity`           | function   | undefined          | `() => void` — called when any worker reports activity (message completion, custom message, ready)                                                                                                                                                                                                                                          |
| `onWorkerExit`         | function   | undefined          | `(code, signal) => void` — called when a worker exits unexpectedly (not during graceful shutdown)                                                                                                                                                                                                                                           |
| `onCustomMessage`      | function   | undefined          | `(message) => void` — called when a worker sends a CUSTOM message                                                                                                                                                                                                                                                                           |

### WorkerPool Methods

| Method                   | Returns                             | Description                                                                                                                                                                                            |
| ------------------------ | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `dispatch(method, args)` | `Promise<unknown>`                  | Call a method on a worker; spawns/queues as needed                                                                                                                                                     |
| `shutdown()`             | `Promise<{ forceExited: boolean }>` | Graceful shutdown: sends END to workers, waits for exit (5s force-kill timeout, 60s with `NEXT_CPU_PROF` so workers can finish writing CPU profiles), then for their stdout/stderr to end (same bound) |
| `shutdownNow()`          | `void`                              | Immediate shutdown: force-kills all workers, rejects in-flight and queued tasks                                                                                                                        |
| `rejectQueued(error)`    | `void`                              | Rejects every queued (not yet running) task with `error`                                                                                                                                               |
| `getStdout()`            | `PassThrough`                       | Merged stdout stream from all workers                                                                                                                                                                  |
| `getStderr()`            | `PassThrough`                       | Merged stderr stream from all workers                                                                                                                                                                  |
| `getWorkerCount()`       | `number`                            | Number of currently alive workers                                                                                                                                                                      |

### Worker Options (high-level)

The `Worker` class wraps `WorkerPool` and adds retry logic, Node.js flag forwarding, and exposed method wiring.

Workers inherit the parent's flags the way Node.js passes them to a child: the parent's CLI flags (`process.execArgv`) stay CLI flags, so they keep precedence over NODE_OPTIONS and CLI-only flags such as `--prof` keep working, and NODE_OPTIONS stays NODE_OPTIONS. Debugger flags (`--inspect*`, `--debug*`, including separate values such as `--inspect-port 9229`) are removed from both, so by default workers don't wait for a debugger or compete for the parent's port (`debuggerPortOffset` re-attaches one on another port for child processes). Callers don't need to pass `NODE_OPTIONS` or flags themselves.

| Option                 | Type                | Default            | Description                                                                                                                                                                                                                                                                           |
| ---------------------- | ------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `exposedMethods`       | string[]            | required           | Methods to wire up from worker module (underscore-prefixed names are skipped)                                                                                                                                                                                                         |
| `workerName`           | string              | undefined          | Human-readable name for error messages (e.g. "Next.js build worker")                                                                                                                                                                                                                  |
| `debuggerPortOffset`   | number \| undefined | undefined          | Child processes only: when the parent is debugged with `--inspect`/`--inspect-brk`, attach the same flag at `parentPort + 1 + offset` (CLI address wins over NODE_OPTIONS) plus the parent's `--inspect-publish-uid`; `undefined` = not inspectable. Threads never get debugger flags |
| `isolatedMemory`       | boolean             | false              | If true, strips `--max-old-space-size` from the inherited CLI flags and NODE_OPTIONS. Only applies to child_process workers — worker_threads share the parent's V8 heap so this flag has no effect in that mode.                                                                      |
| `maxWorkers`           | number              | cpus - 1 (min 1)   | Maximum number of workers to spawn                                                                                                                                                                                                                                                    |
| `maxRetries`           | number              | 0                  | Number of times to re-dispatch a call after a `WorkerExitError` (worker crash). Non-crash errors are never retried.                                                                                                                                                                   |
| `onRestart`            | function            | undefined          | `(method, args, attempt) => void` — called before each retry attempt                                                                                                                                                                                                                  |
| `workerKillRecovery`   | object              | undefined          | Recover from workers killed with SIGKILL from outside the pool (possibly by the OOM killer; see below). `{ isRecoverable(method), recover(), onRecover?(methods), maxRetriesPerCall, budget }`. Counted separately from `maxRetries`                                                  |
| `onWorkerExit`         | function            | undefined          | Passed through to WorkerPool. Also called for a worker that exits while it runs no calls, which rejects nothing                                                                                                                                                                       |
| `maxBootingWorkers`    | number              | ceil(maxWorkers/4) | Passed through to WorkerPool                                                                                                                                                                                                                                                          |
| `concurrencyPerWorker` | number              | 1                  | Passed through to WorkerPool                                                                                                                                                                                                                                                          |
| `enableWorkerThreads`  | boolean             | false              | Passed through to WorkerPool                                                                                                                                                                                                                                                          |
| `sanitizeArgs`         | boolean             | true               | Passed through to WorkerPool                                                                                                                                                                                                                                                          |
| `enableSourceMaps`     | boolean             | false              | Adds `--enable-source-maps` to NODE_OPTIONS and drops an inherited `--no-enable-source-maps` CLI flag                                                                                                                                                                                 |
| `timeout`              | number              | undefined          | Per-worker inactivity timeout in ms. Passed through to WorkerPool.                                                                                                                                                                                                                    |
| `forkOptions.env`      | object              | {}                 | Merged into worker environment. A `NODE_OPTIONS` here replaces the inherited one (`undefined` removes it); debugger flags are stripped either way                                                                                                                                     |
| `forkOptions.execArgv` | string[]            | []                 | Extra Node.js flags appended after the inherited ones. Worker threads reject V8 and per-process flags here                                                                                                                                                                            |
| `forkServer`           | ForkServer          | undefined          | Passed through to WorkerPool                                                                                                                                                                                                                                                          |
| `onActivity`           | function            | undefined          | Called when any worker reports activity (used for activity spinners)                                                                                                                                                                                                                  |
| `onActivityAbort`      | function            | undefined          | Called when a worker produces stdout/stderr output                                                                                                                                                                                                                                    |

### Worker Methods

| Method                    | Returns                             | Description                                                                                                                                              |
| ------------------------- | ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `shutdown()`              | `Promise<{ forceExited: boolean }>` | Graceful shutdown; resolves once all worker output has been written to the parent's stdout/stderr; removes process exit handler; rejects if called twice |
| `shutdownNow()`           | `void`                              | Immediate shutdown; idempotent                                                                                                                           |
| `setOnActivity(cb)`       | `void`                              | Replace the activity callback                                                                                                                            |
| `setOnActivityAbort(cb)`  | `void`                              | Replace the activity-abort callback                                                                                                                      |
| `recoverFromWorkerKill()` | `Promise<boolean>`                  | Wait for the `workerKillRecovery` recovery, for callers that retry killed work themselves; `false` without one or once its budget is used up             |

<!-- alex disable kill killed killer rejects -->

### Recovering from killed workers

A `WorkerExitError` has `killedByPool: true` when the pool killed the worker itself (a worker that hangs while booting), or the fork server that spawned it did (see [Fork Server](#fork-server)). `isExternalWorkerKill(error)` is true for any other SIGKILL exit. That is often the kernel's OOM killer, but an administrator's SIGKILL looks the same, so this is a heuristic.

With `workerKillRecovery`, each such kill takes one from `budget.remaining` (pass one budget object to several `Worker`s to share it), calls `onRecover(methods)` with what the worker was running (nothing while booting or idle), and starts `recover()`, or joins the one already running. The pool's `onExternalKill` hook runs synchronously on the exit, before the killed worker's calls are rejected, and until the recovery settles the pool holds back its queued and new calls and spawns no workers for them, so they don't start new work into the same memory peak; calls already running on other workers continue. A failed call of a recoverable method is then retried, up to `maxRetriesPerCall` times. When the recovery rejects, those calls fail with its error. Once a kill finds the budget used up, it's marked `exhausted`: queued calls are rejected (`rejectQueued`) in every `Worker` sharing the budget, and no call is dispatched anymore on any `Worker` sharing the budget, even one that isn't recoverable (its caller sees the error), and calls still running fail when they finish, with a `WorkerExitError` that says the worker was killed from outside the build and kept getting killed.

On Linux, a child process worker started with `__NEXT_WORKER_OOM_SCORE_ADJ=1` in its environment raises its `/proc/self/oom_score_adj` to the maximum, 1000 (see `oom-score.ts`), which biases the OOM killer toward it. Raising the value needs no privileges; a failed write is ignored. Only the pool that passes it in `forkOptions.env` opts in: it's never inherited from the parent's environment (a `WorkerPool` leaves it out of a forked child's environment unless `forkOptions.env` sets it, and `Worker` passes an explicit `0` otherwise), and the worker removes it from its own environment. Processes the worker spawns still inherit the raised `oom_score_adj` itself. Whether the bias protects another process depends on that process's own `oom_score_adj` and on the cgroup's `memory.oom.group`.

<!-- alex enable kill killed killer rejects -->

The Worker class registers a `process.on('exit')` handler that calls `shutdownNow()` to clean up workers when the parent exits. This handler is removed on `shutdown()`/`shutdownNow()` to prevent listener leaks. Internally, `shutdown()` calls `pool.shutdown()` and `shutdownNow()` calls `pool.shutdownNow()`.
