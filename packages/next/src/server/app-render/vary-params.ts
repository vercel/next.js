import type { Params } from '../request/params'
import type { SearchParams } from '../request/search-params'
import {
  type WorkUnitStore,
  getVaryParamsAccumulator,
  workUnitAsyncStorage,
} from './work-unit-async-storage.external'
import {
  SEARCH_PARAMS_VARY_ID,
  type VaryParamId,
} from '../../shared/lib/segment-cache/vary-params-decoding'
import {
  addToLedger,
  closeLedger,
  createSetLedger,
  emptySetLedger,
  getLedgerValue,
  type SetLedger,
} from './ledgers'

/**
 * Records the vary params of a single segment (or of metadata/rootParams).
 *
 * With `experimental.ledgers`, every segment records into React's one built-in
 * vary params ledger. React attributes each write to the Flight task that's
 * running, and the segment's total is read by capturing its output (see
 * createTransportNode).
 *
 * Otherwise, each segment gets its own userspace accumulator: an
 * `AsyncIterable<VaryParamId>` that Flight serializes into the segment's
 * output. As params are accessed during render, each newly-seen id is yielded
 * into the stream immediately. After rendering, `finishAccumulatingVaryParams`
 * ends the iteration. This mirrors how `StaleTimeIterable` works (see
 * stale-time.ts).
 */
export type VaryParamsAccumulator = SetLedger<VaryParamId>

/**
 * The per-response vary params target, installed on the work unit store of a
 * render that tracks vary params.
 *
 * With `experimental.ledgers` it's the built-in vary params ledger itself.
 * Otherwise it's a mutable structure of userspace accumulators that describes
 * metadata about the response itself.
 */
export type ResponseVaryParamsAccumulator =
  | VaryParamsAccumulator
  | UserspaceResponseVaryParamsAccumulator

type UserspaceResponseVaryParamsAccumulator = {
  /** Vary params accumulator for metadata/viewport (the "head" segment) */
  head: VaryParamsAccumulator
  /** Vary params accumulator for root params access */
  rootParams: VaryParamsAccumulator
  /** Vary params accumulators for each route segment */
  segments: Set<VaryParamsAccumulator>
}

/**
 * A singleton userspace accumulator that's already closed with no params. Use
 * this for segments where we know upfront that no params will be accessed,
 * such as client components or segments without user code.
 *
 * Benefits:
 * - No need to accumulate or close later
 * - Resilient: reads as an empty set even if other tracking fails
 * - Memory efficient: reuses the same object
 *
 * It's never added to the response accumulator's `segments` (callers pass it
 * directly), so `finishAccumulatingVaryParams` doesn't touch it.
 */
export const emptyVaryParamsAccumulator: VaryParamsAccumulator = emptySetLedger

/**
 * Creates the per-response target. `builtInLedger` is the built-in vary params
 * ledger read through ComponentMod; it's only used with `experimental.ledgers`.
 */
export function createResponseVaryParamsAccumulator(
  builtInLedger: VaryParamsAccumulator | null
): ResponseVaryParamsAccumulator {
  if (process.env.__NEXT_LEDGERS) {
    return createSetLedger(builtInLedger)
  }
  // Create the head and rootParams accumulators as top-level fields.
  // Segment accumulators are added to the segments set as they are created.
  return {
    head: createSetLedger<VaryParamId>(null),
    rootParams: createSetLedger<VaryParamId>(null),
    segments: new Set(),
  }
}

function getVaryParamsTarget(
  workUnitStore: WorkUnitStore,
  scope: 'segment' | 'head' | 'rootParams'
): VaryParamsAccumulator | null {
  const target = getVaryParamsAccumulator(workUnitStore)
  if (target === null) {
    return null
  }
  if (process.env.__NEXT_LEDGERS) {
    return target as VaryParamsAccumulator
  }
  const responseAccumulator = target as UserspaceResponseVaryParamsAccumulator
  if (scope !== 'segment') {
    return responseAccumulator[scope]
  }
  const accumulator = createSetLedger<VaryParamId>(null)
  responseAccumulator.segments.add(accumulator)
  return accumulator
}

function getCurrentVaryParamsTarget(
  scope: 'segment' | 'head' | 'rootParams'
): VaryParamsAccumulator | null {
  const workUnitStore = workUnitAsyncStorage.getStore()
  if (!workUnitStore) {
    return null
  }
  return getVaryParamsTarget(workUnitStore, scope)
}

/**
 * Returns the accumulator a segment records its vary params into, or null if
 * the current render doesn't track them. Userspace accumulators are added to
 * the response accumulator associated with the current WorkUnitStore, and can
 * be passed directly to React Flight for serialization.
 */
export function createVaryParamsAccumulator(): VaryParamsAccumulator | null {
  return getCurrentVaryParamsTarget('segment')
}

/**
 * Returns the accumulator for a segment whose output is known upfront to read
 * no params. Built-in tracking still captures it, so it reports an empty set
 * only if the render tracks vary params.
 */
export function getEmptyVaryParamsAccumulator(): VaryParamsAccumulator | null {
  if (process.env.__NEXT_LEDGERS) {
    return createVaryParamsAccumulator()
  }
  return emptyVaryParamsAccumulator
}

export function getMetadataVaryParamsAccumulator(): VaryParamsAccumulator | null {
  return getCurrentVaryParamsTarget('head')
}

// The metadata and viewport are always delivered in a single payload, so they
// don't need to be tracked separately. This may change in the future, but for
// now this is just an alias.
export const getViewportVaryParamsAccumulator = getMetadataVaryParamsAccumulator

/**
 * Returns the response-level root params iterable for serialization. Root
 * params are emitted once at the top level (not folded into every segment);
 * the client unions them into each segment's set.
 *
 * Userspace tracking only. Built-in tracking attributes each root param read
 * to the segment that made it, so there's nothing to emit at the top level.
 */
export function getRootParamsVaryParamsAccumulator(): AsyncIterable<VaryParamId> | null {
  return getLedgerValue(getCurrentVaryParamsTarget('rootParams')) ?? null
}

/**
 * Records that a param was accessed. Adds the param name to the accumulator.
 */
export function accumulateVaryParam(
  accumulator: VaryParamsAccumulator,
  id: VaryParamId
): void {
  addToLedger(accumulator, id)
}

/**
 * Records a root param access.
 */
export function accumulateRootVaryParam(paramName: string): void {
  const rootParamsAccumulator = getCurrentVaryParamsTarget('rootParams')
  if (rootParamsAccumulator !== null) {
    accumulateVaryParam(rootParamsAccumulator, paramName)
  }
}

/**
 * Records a root param access on behalf of a specific work unit: a "use cache"
 * entry reporting the root params it read to the render that consumed it.
 *
 * With built-in tracking, this must run while the consuming render's Flight
 * task is running, so the read is attributed to that task's segment. A write
 * made inside the cache's own render lands on the cache's Flight request
 * instead, and one made from the clean async context a cache entry is
 * generated in is dropped.
 */
export function accumulateRootVaryParamForWorkUnit(
  workUnitStore: WorkUnitStore,
  paramName: string
): void {
  const rootParamsAccumulator = getVaryParamsTarget(workUnitStore, 'rootParams')
  if (rootParamsAccumulator !== null) {
    accumulateVaryParam(rootParamsAccumulator, paramName)
  }
}

export function createVaryingParams(
  accumulator: VaryParamsAccumulator,
  originalParamsObject: Params,
  optionalCatchAllParamName: string | null
): Params {
  if (optionalCatchAllParamName !== null) {
    // When there's an optional catch-all param with no value (e.g.,
    // [[...slug]] at /), the param doesn't exist as a property on the params
    // object. Use a Proxy to track all param access — both existing params
    // and the missing optional param — including enumeration patterns like
    // Object.keys(), spread, for...in, and `in` checks.
    return new Proxy(originalParamsObject, {
      get(target, prop, receiver) {
        if (typeof prop === 'string') {
          if (
            prop === optionalCatchAllParamName ||
            Object.prototype.hasOwnProperty.call(target, prop)
          ) {
            accumulateVaryParam(accumulator, prop)
          }
        }
        return Reflect.get(target, prop, receiver)
      },
      has(target, prop) {
        if (prop === optionalCatchAllParamName) {
          accumulateVaryParam(accumulator, optionalCatchAllParamName)
        }
        return Reflect.has(target, prop)
      },
      ownKeys(target) {
        // Enumerating the params object means the user's code may depend on
        // which params are present, so conservatively track the optional
        // param as accessed.
        accumulateVaryParam(accumulator, optionalCatchAllParamName)
        return Reflect.ownKeys(target)
      },
    })
  }

  // When there's no optional catch-all, all params exist as properties on the
  // object, so we can use defineProperty getters instead of a Proxy. This is
  // faster because the engine can optimize property access on regular objects
  // more aggressively than Proxy trap calls.
  const underlyingParamsWithVarying: Params = {}
  for (const paramName in originalParamsObject) {
    Object.defineProperty(underlyingParamsWithVarying, paramName, {
      get() {
        accumulateVaryParam(accumulator, paramName)
        return originalParamsObject[paramName]
      },
      enumerable: true,
    })
  }
  return underlyingParamsWithVarying
}

export function createVaryingSearchParams(
  accumulator: VaryParamsAccumulator,
  originalSearchParamsObject: SearchParams
): SearchParams {
  // Search params have no fixed schema, so any access — missing-key reads, `in`
  // checks, or enumeration — must register as varying. A Proxy is required
  // (rather than per-property getters) so that enumeration of an empty
  // searchParams object still triggers a vary. All accesses bucket into the
  // single search params id; the segment is keyed by the whole query string.
  // TODO: Split into per-param tracking if the cache key evolves.
  return new Proxy(originalSearchParamsObject, {
    get(target, prop, receiver) {
      if (typeof prop === 'string') {
        accumulateVaryParam(accumulator, SEARCH_PARAMS_VARY_ID)
      }
      return Reflect.get(target, prop, receiver)
    },
    has(target, prop) {
      if (typeof prop === 'string') {
        accumulateVaryParam(accumulator, SEARCH_PARAMS_VARY_ID)
      }
      return Reflect.has(target, prop)
    },
    ownKeys(target) {
      accumulateVaryParam(accumulator, SEARCH_PARAMS_VARY_ID)
      return Reflect.ownKeys(target)
    },
  })
}

/**
 * Closes all userspace accumulators in a ResponseVaryParamsAccumulator,
 * ending their iterables. Call this after rendering is complete.
 *
 * This does NOT merge root params into each segment — root params are
 * serialized separately (at the top level of the response) and unioned in by
 * the client. And it's best-effort: if it's skipped because the render was
 * aborted by sync I/O, the consumer just reads the params each iterable yielded
 * before the abort.
 *
 * If we can't track vary params (e.g., legacy prerender), simply don't call
 * this function - the client treats a missing iterable as "unknown" vary
 * params.
 */
export function finishAccumulatingVaryParams(
  target: ResponseVaryParamsAccumulator
): void {
  if (process.env.__NEXT_LEDGERS) {
    // Built-in totals settle on their own when the response finishes.
    return
  }
  const responseAccumulator = target as UserspaceResponseVaryParamsAccumulator
  closeLedger(responseAccumulator.head)
  closeLedger(responseAccumulator.rootParams)
  for (const segmentAccumulator of responseAccumulator.segments) {
    closeLedger(segmentAccumulator)
  }
}
