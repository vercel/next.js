import type { AppPageModule } from './route-modules/app-page/module'
import { workAsyncStorage } from './app-render/work-async-storage.external'

export type ClientComponentLoaderMetrics = {
  clientComponentLoadStart: number
  clientComponentLoadEnd: number
  clientComponentLoadTimes: number
  clientComponentLoadCount: number
}

/** Metrics owned by one render, including chunks that settle after rendering. */
export class ClientComponentLoadTracker {
  private clientComponentLoadStart = 0
  private clientComponentLoadEnd = 0
  private clientComponentLoadTimes = 0
  private clientComponentLoadCount = 0
  private hasLoads = false
  private pending = 0
  private sealed = false
  private resolveCompletion:
    | ((metrics: ClientComponentLoaderMetrics | undefined) => void)
    | undefined = undefined

  constructor(
    private readonly report: (
      metrics: ClientComponentLoaderMetrics | undefined
    ) => void = () => {}
  ) {}

  isSealed(): boolean {
    return this.sealed
  }

  beginRequire(startTime: number): void {
    this.recordStart(startTime)
    this.clientComponentLoadCount++
    this.pending++
  }

  finishRequire(startTime: number, endTime: number): void {
    this.recordSettlement(startTime, endTime)
  }

  beginChunk(startTime: number): void {
    this.recordStart(startTime)
    this.pending++
  }

  finishChunk(startTime: number, endTime: number): void {
    this.recordSettlement(startTime, endTime)
  }

  snapshot(): ClientComponentLoaderMetrics | undefined {
    if (!this.hasLoads) {
      return undefined
    }

    return {
      clientComponentLoadStart: this.clientComponentLoadStart,
      clientComponentLoadEnd: this.clientComponentLoadEnd,
      clientComponentLoadTimes: this.clientComponentLoadTimes,
      clientComponentLoadCount: this.clientComponentLoadCount,
    }
  }

  /** Stop accepting new loads and report after any in-flight loads settle. */
  finish(): void {
    if (this.sealed) return
    this.sealed = true
    let completion: Promise<ClientComponentLoaderMetrics | undefined>
    if (this.pending === 0) {
      completion = Promise.resolve(this.snapshot())
    } else {
      completion = new Promise((resolve) => {
        this.resolveCompletion = resolve
      })
    }

    // Telemetry is best-effort and must not keep the response open or mask a
    // render error, including when reporting fails.
    void completion.then(this.report).catch((error) => {
      console.error('Failed to report client component loading metrics:', error)
    })
  }

  private recordStart(startTime: number): void {
    if (!this.hasLoads) {
      this.hasLoads = true
      this.clientComponentLoadStart = startTime
    }
  }

  private recordSettlement(startTime: number, endTime: number): void {
    this.clientComponentLoadEnd = endTime
    this.clientComponentLoadTimes += endTime - startTime
    this.pending--

    if (this.sealed && this.pending === 0 && this.resolveCompletion) {
      const resolve = this.resolveCompletion
      this.resolveCompletion = undefined
      resolve(this.snapshot())
    }
  }
}

type AppLoader = AppPageModule['__next_app__']
type ChunkId = Parameters<AppLoader['loadChunk']>[0]

// Scope the telemetry cache to the app entry, not to a global chunk ID or
// promise. Turbopack can return the same fulfilled promise for different chunks.
const loadedChunkIds = new WeakMap<AppLoader, Set<ChunkId>>()

export function wrapClientComponentLoader(
  ComponentMod: AppPageModule
): AppLoader {
  if (!('performance' in globalThis)) {
    return ComponentMod.__next_app__
  }

  const loader = ComponentMod.__next_app__
  let loaded: Set<ChunkId> | undefined
  if (
    process.env.NODE_ENV === 'production' &&
    process.env.NEXT_RUNTIME === 'nodejs' &&
    process.env.TURBOPACK
  ) {
    // Production Node.js chunks stay loaded; dev can invalidate its cache.
    loaded = loadedChunkIds.get(loader)
    if (loaded === undefined) {
      loaded = new Set()
      loadedChunkIds.set(loader, loaded)
    }
  }

  return {
    require: (...args) => {
      const tracker = workAsyncStorage.getStore()?.clientComponentLoadTracker
      if (tracker === undefined || tracker.isSealed()) {
        return ComponentMod.__next_app__.require(...args)
      }

      const startTime = performance.now()
      tracker.beginRequire(startTime)
      let result: ReturnType<AppPageModule['__next_app__']['require']>
      try {
        result = ComponentMod.__next_app__.require(...args)
      } catch (error) {
        tracker.finishRequire(startTime, performance.now())
        throw error
      }

      // Webpack and Turbopack return native Promises for async modules. A
      // synchronous module may export `then`, so do not probe arbitrary exports.
      if (result instanceof Promise) {
        const onSettled = () => {
          tracker.finishRequire(startTime, performance.now())
        }
        result.then(onSettled, onSettled)
      } else {
        tracker.finishRequire(startTime, performance.now())
      }
      return result
    },
    loadChunk: (id) => {
      if (loaded?.has(id)) {
        return loader.loadChunk(id)
      }

      const tracker = workAsyncStorage.getStore()?.clientComponentLoadTracker
      if (tracker === undefined || tracker.isSealed()) {
        return loader.loadChunk(id)
      }

      const startTime = performance.now()
      tracker.beginChunk(startTime)
      let result: ReturnType<AppLoader['loadChunk']>
      try {
        result = loader.loadChunk(id)
      } catch (error) {
        tracker.finishChunk(startTime, performance.now())
        throw error
      }

      // React can depend on the original promise identity.
      const onSettled = () => {
        tracker.finishChunk(startTime, performance.now())
      }
      result.then(
        loaded === undefined
          ? onSettled
          : () => {
              loaded.add(id)
              onSettled()
            },
        onSettled
      )
      return result
    },
  }
}

export function getClientComponentLoaderMetrics(
  options: { reset?: boolean } = {}
): ClientComponentLoaderMetrics | undefined {
  const workStore = workAsyncStorage.getStore()
  const tracker = workStore?.clientComponentLoadTracker
  const metrics = tracker?.snapshot()

  if (options.reset && workStore) {
    // Pending settlements still hold their original tracker. Detaching it only
    // affects subsequent reads and loads in this render.
    workStore.clientComponentLoadTracker = undefined
  }

  return metrics
}
