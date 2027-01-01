import type { Params } from '../../server/request/params'

interface CacheLifetime {}
const cached = new WeakMap<CacheLifetime, Promise<any>>()

export function makeUntrackedClientPromise<T extends CacheLifetime>(
  value: T
): Promise<T> {
  let promise = cached.get(value)
  if (!promise) {
    promise = Promise.resolve(value)
    // Mark it as fulfilled the way React does once it has tracked it, so `use()`
    // can unwrap it without suspending.
    // TODO(as-any): pre-existing cast, not yet reviewed
    // eslint-disable-next-line @next/internal/no-as-any
    ;(promise as any).status = 'fulfilled'
    // TODO(as-any): pre-existing cast, not yet reviewed
    // eslint-disable-next-line @next/internal/no-as-any
    ;(promise as any).value = value
    cached.set(value, promise)
  }
  return promise
}

export function createRenderParamsFromClient(
  clientParams: Params
): Promise<Params> {
  return makeUntrackedClientPromise(clientParams)
}
