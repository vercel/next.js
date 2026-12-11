import {
  constants,
  performance,
  PerformanceObserver,
  type PerformanceEntry,
} from 'perf_hooks'
import v8 from 'v8'
import { isMainThread } from 'worker_threads'
import type { MemorySnapshot } from './worker-session'

const GC_FLOOR_WINDOW = 10

export function isMajorGc(entry: PerformanceEntry): boolean {
  // Incremental marking does not indicate a completed collection.
  const gcEntry = entry as PerformanceEntry & {
    detail?: { kind?: number }
    kind?: number
  }
  return (
    (gcEntry.detail?.kind ?? gcEntry.kind) ===
    constants.NODE_PERFORMANCE_GC_MAJOR
  )
}

/**
 * Samples event loop utilization and memory for the admission controller.
 * Each `read()` reports utilization since the previous `read()`.
 * GC observations are advisory: callbacks run asynchronously, so their heap
 * readings include allocations made after collection. They cannot establish
 * retained heap or justify terminating a worker.
 */
export class MemoryMonitor {
  private lastEventLoopUtilization = performance.eventLoopUtilization()
  private postGcHeap: number | undefined
  private recentPostGc: number[] = []
  private observer: PerformanceObserver | undefined

  constructor() {
    try {
      this.observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          if (isMajorGc(entry)) {
            const used = v8.getHeapStatistics().used_heap_size
            this.postGcHeap = used
            this.recentPostGc.push(used)
            if (this.recentPostGc.length > GC_FLOOR_WINDOW) {
              this.recentPostGc.shift()
            }
          }
        }
      })
      this.observer.observe({ entryTypes: ['gc'] })
    } catch {
      // Without GC events the controller falls back to live heap usage.
    }
  }

  read(): MemorySnapshot {
    const { utilization: eventLoopUtilization } =
      performance.eventLoopUtilization(this.lastEventLoopUtilization)
    this.lastEventLoopUtilization = performance.eventLoopUtilization()
    // Avoid `process.memoryUsage()` here: it walks every heap page, which
    // is expensive with a large heap and adds up when sampled 10 times a
    // second. `v8.getHeapStatistics()` and `process.memoryUsage.rss()` are
    // cheap.
    const heap = v8.getHeapStatistics()
    const rss = process.memoryUsage.rss()
    return {
      eventLoopUtilization,
      heapUsed: heap.used_heap_size,
      heapLimit: heap.heap_size_limit,
      // In worker thread mode RSS belongs to the whole build process, not
      // this worker, so it can't be compared to a per-worker budget.
      rss: isMainThread ? rss : 0,
      // RSS rarely shrinks after a burst: freed memory stays mapped and is
      // reused before the process grows again. Track what is actually
      // allocated (JS heap plus memory held by buffers) instead, so a worker
      // that freed memory can take pages again.
      liveRss: heap.used_heap_size + (heap.external_memory ?? 0),
      postGcHeap: this.postGcHeap,
      postGcFloor: this.recentPostGc.length
        ? Math.min(...this.recentPostGc)
        : undefined,
    }
  }

  dispose(): void {
    this.observer?.disconnect()
  }
}
