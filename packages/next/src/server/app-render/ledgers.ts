import * as React from 'react'
import { getServerReact } from '../runtime-reacts.external'
import type { VaryParamId } from '../../shared/lib/segment-cache/vary-params-decoding'
import { InvariantError } from '../../shared/lib/invariant-error'
import { RuntimeDataStage } from '../../shared/lib/rsc-transport'
import type { StaticPrerenderStage } from '../dynamic-rendering-utils'
import { RenderStage } from './staged-rendering'

declare const builtInLedger: unique symbol

/**
 * A ledger that render metadata is recorded into. With `experimental.ledgers`
 * it's one of React's built-in Ledger identities: writes go through
 * `addToLedger` and are attributed to whatever Flight task is running, and the
 * total is read with `captureLedgers`. Otherwise it's a userspace accumulator
 * owned by one render, whose `value` is what Flight serializes.
 *
 * `Value` describes the userspace transport. Built-in totals come from
 * `captureLedgers` instead.
 */
export type Ledger<Entry, Value> =
  | { readonly [builtInLedger]: { entry: Entry; value: Value } }
  | { add(entry: Entry): void; close(): void; readonly value: Value }

export type SetLedger<T> = Ledger<T, AsyncIterable<T>>

/**
 * A ledger whose total is the smallest number written to it. The userspace
 * transport is an iterable of the running minimum, like `StaleTimeIterable`.
 */
export type MinLedger = Ledger<number, AsyncIterable<number>>

const reactWithLedgers = React as unknown as {
  createSetLedger?: <T>() => SetLedger<T>
  createMinLedger?: () => MinLedger
  captureLedgers?: unknown
}

/**
 * The built-in vary params ledger. Only the react-server copy of this module
 * creates it. Other layers must read it through ComponentMod so writes and
 * captures share one identity. It's null when Ledgers are disabled.
 */
export const VaryParamsLedger: SetLedger<VaryParamId> | null =
  process.env.__NEXT_LEDGERS &&
  typeof reactWithLedgers.createSetLedger === 'function'
    ? reactWithLedgers.createSetLedger<VaryParamId>()
    : null

/**
 * The built-in stale time ledger, in seconds. Created and shared the same way
 * as `VaryParamsLedger`. It's null when Ledgers are disabled; without them,
 * stale time is only tracked for the whole response (see stale-time.ts).
 */
export const StaleTimeLedger: MinLedger | null =
  process.env.__NEXT_LEDGERS &&
  typeof reactWithLedgers.createMinLedger === 'function'
    ? reactWithLedgers.createMinLedger()
    : null

/**
 * The built-in runtime data ledger. Each entry is the first static stage
 * (a `RenderStage`) affected by runtime data that a static prerender read, so
 * a segment's total is the earliest stage a runtime request would render more
 * of it. Created and shared the same way as `VaryParamsLedger`. It's null
 * when Ledgers are disabled. There's no userspace transport: without built-in
 * Ledgers, runtime data access is only tracked for the whole response.
 */
export const RuntimeDataLedger: MinLedger | null =
  process.env.__NEXT_LEDGERS &&
  typeof reactWithLedgers.createMinLedger === 'function'
    ? reactWithLedgers.createMinLedger()
    : null

/**
 * Wraps `data` so the writes Flight attributes to it while rendering it are
 * totalled per ledger. On the client each total decodes as a promise that
 * settles when the response finishes streaming, with the entries received by
 * then. On the server a total can only be serialized, never read.
 *
 * Only defined in the react-server copy of this module. Other layers use it
 * through ComponentMod.
 */
export const captureLedgers = reactWithLedgers.captureLedgers as {
  <T, Entry>(
    data: T,
    ledgers: readonly [SetLedger<Entry>]
  ): { data: T; ledgers: [PromiseLike<Set<Entry>>] }
  <T, Entry>(
    data: T,
    ledgers: readonly [SetLedger<Entry>, MinLedger]
  ): {
    data: T
    ledgers: [PromiseLike<Set<Entry>>, PromiseLike<number | undefined>]
  }
  <T, Entry>(
    data: T,
    ledgers: readonly [SetLedger<Entry>, MinLedger, MinLedger]
  ): {
    data: T
    ledgers: [
      PromiseLike<Set<Entry>>,
      PromiseLike<number | undefined>,
      PromiseLike<number | undefined>,
    ]
  }
}

/**
 * The ledger a render records into: the shared built-in identity when Ledgers
 * are enabled, or a new userspace accumulator otherwise. Pass the built-in
 * identity read through ComponentMod; it's only consulted when Ledgers are
 * enabled.
 */
export function createSetLedger<T>(builtIn: SetLedger<T> | null): SetLedger<T> {
  if (process.env.__NEXT_LEDGERS) {
    if (builtIn === null) {
      throw new InvariantError(
        'Expected the built-in ledger to exist when Ledgers are enabled.'
      )
    }
    return builtIn
  }
  return new SetLedgerAccumulator<T>()
}

/**
 * Records an entry. A built-in write must run on the react-server React
 * instance, inside a running Flight task; otherwise React drops it.
 */
export function addToLedger<Entry, Value>(
  ledger: Ledger<Entry, Value>,
  entry: Entry
): void {
  if (process.env.__NEXT_LEDGERS) {
    const serverReact = (getServerReact() ?? React) as unknown as {
      addToLedger(ledger: Ledger<Entry, Value>, entry: Entry): void
    }
    serverReact.addToLedger(ledger, entry)
  } else {
    ;(ledger as { add(entry: Entry): void }).add(entry)
  }
}

/**
 * Records the first stage a runtime data access affects in the built-in
 * runtime data ledger. Like any built-in write, it must run at the access.
 */
export function addRuntimeDataStage(
  ledger: MinLedger,
  firstAffectedStage: StaticPrerenderStage
): void {
  addToLedger(ledger, getRuntimeDataStage(firstAffectedStage))
}

function getRuntimeDataStage(stage: StaticPrerenderStage): RuntimeDataStage {
  switch (stage) {
    case RenderStage.ShellStatic:
      return RuntimeDataStage.Shell
    case RenderStage.PrefetchStatic:
      return RuntimeDataStage.Prefetch
    case RenderStage.NavigationStatic:
      return RuntimeDataStage.Navigation
  }
}

/** Ends a userspace ledger's stream. Built-in ledgers need no closing. */
export function closeLedger(ledger: Ledger<unknown, unknown>): void {
  if (!process.env.__NEXT_LEDGERS) {
    ;(ledger as { close(): void }).close()
  }
}

/**
 * The value to serialize for a userspace ledger, or undefined for a built-in
 * one, whose totals come from `captureLedgers`.
 */
export function getLedgerValue<Entry, Value>(
  ledger: Ledger<Entry, Value> | null
): Value | undefined {
  if (process.env.__NEXT_LEDGERS || ledger === null) {
    return undefined
  }
  return (ledger as { readonly value: Value }).value
}

/**
 * The userspace transport for a ledger: an `AsyncIterable` that Flight
 * serializes into the render output. Each value is queued for the stream as
 * soon as it's pushed, with no step at the end of the render that has to run
 * for the client to read anything. If a prerender is aborted by sync I/O, the
 * values pushed before the abort are already in the stream, and they're
 * exactly what the partial response depends on.
 *
 * Supports a single concurrent iteration: Flight iterates it exactly once.
 */
class LedgerStream<T> implements AsyncIterable<T> {
  protected done = false
  private resolve: ((result: IteratorResult<T>) => void) | null = null
  private buffer: T[] = []

  get value(): this {
    return this
  }

  protected push(value: T): void {
    if (this.resolve !== null) {
      this.resolve({ value, done: false })
      this.resolve = null
    } else {
      this.buffer.push(value)
    }
  }

  /** Ends the iteration. Best-effort: if skipped (e.g. on a sync-I/O abort),
   * the consumer simply reads the values pushed so far. */
  close(): void {
    if (this.done) {
      return
    }
    this.done = true
    if (this.resolve !== null) {
      this.resolve({ value: undefined, done: true })
      this.resolve = null
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        if (this.buffer.length > 0) {
          return Promise.resolve({ value: this.buffer.shift()!, done: false })
        }
        if (this.done) {
          return Promise.resolve({ value: undefined, done: true })
        }
        return new Promise<IteratorResult<T>>((resolve) => {
          this.resolve = resolve
        })
      },
    }
  }
}

/**
 * A userspace set ledger. Each entry is emitted at most once: `add` dedupes
 * against the entries already pushed, so the stream never contains a
 * duplicate.
 */
class SetLedgerAccumulator<T> extends LedgerStream<T> {
  private seen = new Set<T>()

  add(value: T): void {
    if (this.done || this.seen.has(value)) {
      return
    }
    this.seen.add(value)
    this.push(value)
  }
}

/**
 * A userspace set ledger that's already closed with no entries, for output
 * known upfront to depend on nothing. Safe to share: it only ever yields
 * "done", even with concurrent consumers.
 */
export const emptySetLedger: SetLedger<never> = new SetLedgerAccumulator()
;(emptySetLedger as SetLedgerAccumulator<never>).close()
