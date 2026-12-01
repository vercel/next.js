/**
 * Ledger Decoding
 *
 * Reads the values the server sends for render metadata ledgers (see
 * server/app-render/ledgers.ts). This module is shared between server and
 * client.
 */

import { readFulfilledValue } from './rsc-transport'

/**
 * A ledger's value on the wire. With `experimental.ledgers` it's a built-in
 * Ledger total: a promise that settles with the total once the response that
 * carries it finishes streaming (or with the entries received, if the
 * response was cut short). Otherwise it's a userspace `AsyncIterable` of
 * entries, which can only be read from a fully-buffered response.
 */
export type LedgerValue<Entry, Total> =
  | AsyncIterable<Entry>
  | PromiseLike<Total>

export type SetLedgerValue<T> = LedgerValue<T, Set<T>>

/**
 * Reads the entries already in a set ledger's value, without waiting. A
 * built-in total reads as null until it settles. A userspace iterable reads
 * every entry yielded up to the point the stream suspends: a normally-closed
 * iterable drains fully, while one left hanging (a sync-I/O abort, or a
 * `close()` whose row hasn't flushed yet) drains to the prefix already in the
 * stream.
 */
export function readSetLedger<T>(value: SetLedgerValue<T>): Set<T> | null {
  if (process.env.__NEXT_LEDGERS) {
    return readFulfilledValue(value as PromiseLike<Set<T>>, null)
  }
  const total = new Set<T>()
  const iterator = (value as AsyncIterable<T>)[Symbol.asyncIterator]()
  while (true) {
    // Each iterator result is a Flight chunk whose settled state
    // `readFulfilledValue` reads off the thenable's status.
    const step = readFulfilledValue(iterator.next(), undefined)
    if (step === undefined || step.done) {
      return total
    }
    total.add(step.value)
  }
}
