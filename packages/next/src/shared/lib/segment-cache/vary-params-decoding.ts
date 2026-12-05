/**
 * Vary Params Decoding
 *
 * This module is shared between server and client.
 */

import { readFulfilledValue } from '../rsc-transport'
import { readSetLedger, type SetLedgerValue } from '../ledger-decoding'

/**
 * The vary path id for search params. Path params are identified by their
 * name. Search params don't have a fixed set of names, so any access to them
 * is reported under this one id, and the segment is keyed by the whole search
 * string (see createVaryingSearchParams in app-render/vary-params.ts).
 *
 * It's a number so it can't collide with a param name. `app/[?]/page.tsx` is a
 * valid route.
 */
export const SEARCH_PARAMS_VARY_ID = 0

// Path param names, and SEARCH_PARAMS_VARY_ID for the search params.
export type VaryParamId = string | number

/**
 * The params a piece of rendered output depends on — the ids of the vary path
 * nodes it read: path param names, and SEARCH_PARAMS_VARY_ID for the search
 * params — as the source that reports them rather than a snapshot of it.
 *
 * A built-in Ledger total (`experimental.ledgers`) is kept as the promise the
 * server sent: it may still be pending while the render that produced it
 * streams, and it settles with the final set when that render finishes. The
 * userspace wire iterables can only be drained from a fully-buffered
 * response; they are drained once at decode into an already-settled thenable.
 * Both are read the same way, at the point a decision needs the set
 * (readVaryParams), so a value stored while its render was in flight still
 * reads correctly later.
 */
export type VaryParams = PromiseLike<Set<VaryParamId>>

/**
 * Vary params on the wire. With `experimental.ledgers`, a built-in Ledger
 * total that includes every param the segment's output read, root params
 * included.
 *
 * Otherwise, an `AsyncIterable<VaryParamId>` that yields each accessed param
 * id exactly once (the server dedupes before emitting). Because each access is
 * flushed into the stream as it happens, there's no step at the end of the
 * render that has to run for the client to read anything. If a prerender is
 * aborted by sync I/O, the params yielded before the abort are already in the
 * stream, and they're exactly the params the partial response actually
 * depends on. Root params are NOT included in a segment's own iterable.
 * They're emitted once at the top level of the response (as a separate
 * iterable) and unioned in by `decodeVaryParams`, because root params can be
 * accessed at any point during the render — folding them into every segment
 * would otherwise require a merge once the whole render is complete.
 */
export type VaryParamsValue = SetLedgerValue<VaryParamId>

/**
 * Converts a segment's (or the head's) vary params off the wire, at the
 * decode boundary.
 *
 * A built-in total is returned as-is. It already includes the root params its
 * output read, and it settles on its own, so it carries dependency
 * information even for a response that's still streaming.
 *
 * Userspace iterables are drained here, unioning in the response-level root
 * params. Root params are emitted once at the top level rather than folded
 * into every segment by the server, so every decode recombines them here —
 * building the merge into the decode means a caller can't forget it.
 *
 * Returns null ("unknown", key on all params) when the segment's own value is
 * absent (tracking wasn't enabled, e.g. not a prerender) and, for userspace
 * tracking, when the root params are absent. A segment's own iterable never
 * includes root params (those are accessed in layouts above it), so narrowing
 * on the segment set alone would wrongly assume no root params were accessed.
 * Callers pass no root params for responses that stream in incrementally,
 * whose iterables can't be drained yet.
 *
 * When both are present each is authoritative even when it drains to the empty
 * set — a tracked segment that read no params, with no root params accessed,
 * can be shared across all param values.
 */
export function decodeVaryParams(
  value: VaryParamsValue | null | undefined,
  rootValue: VaryParamsValue | null | undefined
): VaryParams | null {
  if (value === null || value === undefined) {
    return null
  }
  if (process.env.__NEXT_LEDGERS) {
    return value as VaryParams
  }
  if (rootValue === null || rootValue === undefined) {
    return null
  }
  // Userspace reads never return null.
  const total = readSetLedger(value)!
  for (const id of readSetLedger(rootValue)!) {
    total.add(id)
  }
  return createVaryParams(total)
}

/**
 * Wraps an already-known set as a vary params source. Shaped like a settled
 * Flight promise so readVaryParams can read it off the thenable's status.
 */
export function createVaryParams(total: Set<VaryParamId>): VaryParams {
  // TODO: Don't need to use a native promise. Just inline a thenable that
  // immediately calls its listener.
  const settled = Promise.resolve(total) as Promise<Set<VaryParamId>> & {
    status: 'fulfilled'
    value: Set<VaryParamId>
  }
  settled.status = 'fulfilled'
  settled.value = total
  return settled
}

/**
 * Reads the set from a vary params source. Null when it is not available,
 * either not yet (the render that produced it is still streaming) or ever
 * (the render was aborted before reporting); the reader assumes every param
 * varies.
 */
export function readVaryParams(
  varyParams: VaryParams
): Set<VaryParamId> | null {
  return readFulfilledValue(varyParams, null)
}
