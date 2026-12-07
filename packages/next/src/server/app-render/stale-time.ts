import type { ExperimentalConfig } from '../config-shared'
import { INFINITE_CACHE } from '../../lib/constants'
import { addToLedger } from './ledgers'
import {
  type WorkUnitStore,
  getStaleTimeLedger,
} from './work-unit-async-storage.external'

/**
 * An AsyncIterable<number> that yields staleTime values. Each call to
 * `update()` yields the new value. When `close()` is called, the iteration
 * ends.
 *
 * This is included in the RSC payload so Flight serializes each yielded value
 * into the stream immediately. If the prerender is aborted by sync IO, the last
 * yielded value is already in the stream, allowing the prerender to be aborted
 * synchronously.
 */
export class StaleTimeIterable {
  private _resolve: ((result: IteratorResult<number>) => void) | null = null
  private _done = false
  private _buffer: number[] = []

  /** The last value passed to `update()`. */
  public currentValue: number = 0

  update(value: number): void {
    if (this._done) return
    this.currentValue = value
    if (this._resolve) {
      this._resolve({ value, done: false })
      this._resolve = null
    } else {
      this._buffer.push(value)
    }
  }

  close(): void {
    if (this._done) return
    this._done = true
    if (this._resolve) {
      this._resolve({ value: undefined, done: true })
      this._resolve = null
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<number> {
    return {
      next: () => {
        if (this._buffer.length > 0) {
          return Promise.resolve({ value: this._buffer.shift()!, done: false })
        }
        if (this._done) {
          return Promise.resolve({ value: undefined, done: true })
        }
        return new Promise<IteratorResult<number>>((resolve) => {
          this._resolve = resolve
        })
      },
    }
  }
}

export function createSelectStaleTime(experimental: ExperimentalConfig) {
  return (stale: number) =>
    stale === INFINITE_CACHE &&
    typeof experimental.staleTimes?.static === 'number'
      ? experimental.staleTimes.static
      : stale
}

/**
 * Intercepts writes to the `stale` field on the prerender store and yields
 * each update (after applying selectStaleTime) through the iterable. This
 * ensures the latest stale time is always serialized in the Flight stream,
 * even if the prerender is aborted by sync IO.
 */
export function trackStaleTime(
  store: { stale: number },
  iterable: StaleTimeIterable,
  selectStaleTime: (stale: number) => number
): void {
  let _stale = store.stale
  iterable.update(selectStaleTime(_stale))
  Object.defineProperty(store, 'stale', {
    get: () => _stale,
    set: (value: number) => {
      _stale = value
      iterable.update(selectStaleTime(value))
    },
    configurable: true,
    enumerable: true,
  })
}

/**
 * Records a stale time (in seconds) in the stale time ledger of the render
 * `workUnitStore` belongs to, if it tracks each segment's stale time. React
 * attributes it to the segment whose output is rendering, so this must run
 * while that segment's Flight task is running; otherwise React drops it.
 *
 * This is in addition to lowering the response's `stale`. The segment's total
 * must see the value even when another segment already lowered the response's
 * minimum further.
 */
export function accumulateStaleTimeForWorkUnit(
  workUnitStore: WorkUnitStore,
  stale: number
): void {
  // An infinite stale time can't lower a minimum. Leaving it out keeps an
  // otherwise-empty total empty, and the client gives an empty total the
  // static stale time, which is what `createSelectStaleTime` picks for an
  // infinite response.
  if (stale >= INFINITE_CACHE) {
    return
  }
  const ledger = getStaleTimeLedger(workUnitStore)
  if (ledger !== null) {
    addToLedger(ledger, stale)
  }
}
