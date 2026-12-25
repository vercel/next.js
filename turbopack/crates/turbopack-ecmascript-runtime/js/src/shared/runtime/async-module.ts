/// <reference path="./runtime-types.d.ts" />
/// <reference path="./runtime-utils.ts" />

/**
 * Top-level-await / async-module machinery. This is only included in the runtime
 * when the module graph actually contains an async module (a module with
 * top-level await, or one that transitively depends on one). When no async
 * module is present, the chunk items never reference `__turbopack_context__.a`,
 * so this whole file can be omitted.
 *
 * everything below is adapted from webpack
 * https://github.com/webpack/webpack/blob/6be4065ade1e252c1d8dcba4af0f43e32af1bdc1/lib/runtime/AsyncModuleRuntimeModule.js#L13
 */

const turbopackQueues = Symbol('turbopack queues')
const turbopackExports = Symbol('turbopack exports')
const turbopackError = Symbol('turbopack error')
const turbopackRequireExports = Symbol('turbopack require exports')

const enum QueueStatus {
  Unknown = -1,
  Unresolved = 0,
  Resolved = 1,
}

type AsyncQueueFn = (() => void) & { queueCount: number }
type AsyncQueue = AsyncQueueFn[] & {
  status: QueueStatus
}

type Dep = Exports | AsyncModulePromise | Promise<Exports>

type AsyncModuleExt = {
  [turbopackQueues]: (fn: (queue: AsyncQueue) => void) => void
  [turbopackExports]: Exports
  [turbopackError]?: any
}

type AsyncModulePromise<T = Exports> = Promise<T> & AsyncModuleExt

type AsyncModuleObject = Module & {
  /**
   * Returns the promise that `require()` of the async module resolves to (see `asyncModule`).
   */
  [turbopackRequireExports]?: () => AsyncModulePromise
}

function isPromise<T = any>(maybePromise: any): maybePromise is Promise<T> {
  return (
    maybePromise != null &&
    typeof maybePromise === 'object' &&
    'then' in maybePromise &&
    typeof maybePromise.then === 'function'
  )
}

function isAsyncModuleExt<T extends {}>(obj: T): obj is AsyncModuleExt & T {
  return turbopackQueues in obj
}

function createPromise<T>() {
  let resolve: (value: T | PromiseLike<T>) => void
  let reject: (reason?: any) => void

  const promise = new Promise<T>((res, rej) => {
    reject = rej
    resolve = res
  })

  return {
    promise,
    resolve: resolve!,
    reject: reject!,
  }
}

function resolveQueue(queue?: AsyncQueue) {
  if (queue && queue.status !== QueueStatus.Resolved) {
    queue.status = QueueStatus.Resolved
    queue.forEach((fn) => fn.queueCount--)
    queue.forEach((fn) => (fn.queueCount-- ? fn.queueCount++ : fn()))
  }
}

function wrapDeps(deps: Dep[]): AsyncModuleExt[] {
  return deps.map((dep): AsyncModuleExt => {
    if (dep !== null && typeof dep === 'object') {
      if (isAsyncModuleExt(dep)) return dep
      if (isPromise(dep)) {
        const queue: AsyncQueue = Object.assign([], {
          status: QueueStatus.Unresolved,
        })

        const obj: AsyncModuleExt = {
          [turbopackExports]: {},
          [turbopackQueues]: (fn: (queue: AsyncQueue) => void) => fn(queue),
        }

        dep.then(
          (res) => {
            obj[turbopackExports] = res
            resolveQueue(queue)
          },
          (err) => {
            obj[turbopackError] = err
            resolveQueue(queue)
          }
        )

        return obj
      }
    }

    return {
      [turbopackExports]: dep,
      [turbopackQueues]: () => {},
    }
  })
}

function asyncModule(
  this: TurbopackBaseContext<Module>,
  body: (
    handleAsyncDependencies: (
      deps: Dep[]
    ) => Exports[] | Promise<() => Exports[]>,
    asyncResult: (err?: any) => void
  ) => void,
  hasAwait: boolean
) {
  const module = this.m
  const queue: AsyncQueue | undefined = hasAwait
    ? Object.assign([], { status: QueueStatus.Unknown })
    : undefined

  const depQueues: Set<AsyncQueue> = new Set()

  const { resolve, reject, promise: rawPromise } = createPromise<Exports>()

  const promise: AsyncModulePromise = Object.assign(rawPromise, {
    [turbopackExports]: module.exports,
    [turbopackQueues]: (fn) => {
      queue && fn(queue)
      depQueues.forEach(fn)
      promise['catch'](() => {})
    },
  } satisfies AsyncModuleExt)

  // The value last assigned to `module.exports`. It is the ESM namespace, unless the module
  // exports a single value (`exportValue`): then `require()` resolves to the value itself, while
  // ESM imports resolve to the namespace.
  let requireExports: Exports = module.exports
  let requirePromise: AsyncModulePromise | undefined

  Object.defineProperty(module, 'exports', {
    get(): any {
      return promise
    },
    set(v: any) {
      if (v !== promise) {
        requireExports = v
        promise[turbopackExports] = v
      }
    },
  })
  Object.defineProperty(module, 'namespaceObject', {
    get(): any {
      return promise
    },
    set(v: any) {
      // Calling `esmExport` leads to this.
      if (v !== promise) {
        promise[turbopackExports] = v
      }
    },
  })
  ;(module as AsyncModuleObject)[turbopackRequireExports] = () => {
    if (!requirePromise) {
      const derivedPromise: Promise<Exports> = promise.then(
        () => requireExports
      )
      requirePromise = Object.assign(derivedPromise, {
        [turbopackQueues]: (fn: (queue: AsyncQueue) => void) => {
          promise[turbopackQueues](fn)
          // The error is propagated through `turbopackError` to the dependent async module.
          derivedPromise['catch'](() => {})
        },
      }) as AsyncModulePromise
      Object.defineProperties(requirePromise, {
        [turbopackExports]: { get: () => requireExports },
        [turbopackError]: { get: () => promise[turbopackError] },
      })
    }
    return requirePromise
  }

  function handleAsyncDependencies(deps: Dep[]) {
    const currentDeps = wrapDeps(deps)

    const getResult = () =>
      currentDeps.map((d) => {
        if (d[turbopackError]) throw d[turbopackError]
        return d[turbopackExports]
      })

    const { promise, resolve } = createPromise<() => Exports[]>()

    const fn: AsyncQueueFn = Object.assign(() => resolve(getResult), {
      queueCount: 0,
    })

    function fnQueue(q: AsyncQueue) {
      if (q !== queue && !depQueues.has(q)) {
        depQueues.add(q)
        if (q && q.status === QueueStatus.Unresolved) {
          fn.queueCount++
          q.push(fn)
        }
      }
    }

    currentDeps.map((dep) => dep[turbopackQueues](fnQueue))

    return fn.queueCount ? promise : getResult()
  }

  function asyncResult(err?: any) {
    if (err) {
      reject((promise[turbopackError] = err))
    } else {
      resolve(promise[turbopackExports])
    }

    resolveQueue(queue)
  }

  body(handleAsyncDependencies, asyncResult)

  if (queue && queue.status === QueueStatus.Unknown) {
    queue.status = QueueStatus.Unresolved
  }
}
contextPrototype.a = asyncModule

/**
 * Replaces `commonJsRequire` when the module graph contains async modules: `require()` of an
 * async module resolves to its `module.exports` rather than to its ESM namespace.
 *
 * For an async module this returns a promise derived from the module promise, not the module
 * promise itself: the value a module exports with `exportValue` is only known once the module has
 * evaluated. The derived promise implements the same async dependency protocol.
 */
function asyncModuleCommonJsRequire(
  this: TurbopackBaseContext<Module>,
  id: ModuleId
): Exports {
  const module = getOrInstantiateModuleFromParent(
    id,
    this.m
  ) as AsyncModuleObject
  const requireExports = module[turbopackRequireExports]
  return requireExports ? requireExports() : module.exports
}
contextPrototype.r = asyncModuleCommonJsRequire
