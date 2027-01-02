import type { CacheEntry, CacheHandler } from '../lib/cache-handlers/types'
import { workAsyncStorage } from '../app-render/work-async-storage.external'
import { cloneCacheEntry } from './clone-cache-entry'

/**
 * The subset of the cache-handler interface used on the per-invocation
 * read/write path in the "use cache" wrapper. Tag operations are intentionally
 * excluded: they are applied to the front and backing handlers individually by
 * the registry accessors (`getCacheHandlers` / `getCacheHandlerEntries`), never
 * through this composite, so the composite is never registered.
 */
export type CacheReadWriteHandler = Pick<CacheHandler, 'get' | 'set'>

/**
 * Development-only. Puts a fast built-in in-memory `front` handler in front of
 * a slower or persistent user-configured `backing` handler. Its only job is to
 * guarantee that cache hits resolve in a microtask (so they aren't counted as
 * cache misses at a staged-render boundary, which would otherwise surface a
 * cold cache indicator), while keeping the front in sync with the backing.
 *
 * It implements only `get` and `set` because that is all the wrapper calls on
 * its handler. Regeneration is never done here; this only reads, mirrors, and
 * writes through.
 *
 * The handler is a per-kind singleton (the front and backing are both shared),
 * so its in-flight map can serialize background front syncs for a key across
 * concurrent reads, running them one at a time instead of in parallel.
 */
export function createTieredCacheHandler(
  front: CacheHandler,
  backing: CacheHandler
): CacheReadWriteHandler {
  // Holds the in-flight (or chained) background sync per key, so a sync for a
  // key runs after any earlier one for that key rather than in parallel.
  const inFlightSyncs = new Map<string, Promise<void>>()
  // Incremented whenever a write for a key starts. Background syncs capture
  // the generation they started under and abandon any front update if a newer
  // write has started since, so they can never overwrite a newer front entry.
  const writeGenerations = new Map<string, number>()

  function scheduleBackgroundSync(
    cacheKey: string,
    sync: () => Promise<void>
  ): void {
    // Serialize syncs per key: chain this one after any in-flight sync rather
    // than running a second in parallel. The trailing sync still re-reads the
    // backing, so the front converges to the latest state; a later read is
    // never dropped in favor of an earlier, possibly stale, in-flight read.
    const previous = inFlightSyncs.get(cacheKey)

    let pending: Promise<void>
    if (previous) {
      pending = previous.then(sync)
    } else {
      pending = sync()
    }

    pending = pending.finally(() => {
      if (inFlightSyncs.get(cacheKey) === pending) {
        inFlightSyncs.delete(cacheKey)
      }
    })

    inFlightSyncs.set(cacheKey, pending)

    // Register the sync on the current request's revalidation writes so it is
    // awaited rather than left untracked. Reading the work store here (rather
    // than capturing it at construction) is what lets the handler be a shared
    // singleton; `get` always runs within the request's async context, so the
    // store is present.
    const workStore = workAsyncStorage.getStore()
    if (workStore) {
      workStore.pendingRevalidateWrites ??= []
      workStore.pendingRevalidateWrites.push(pending)
    }
  }

  return {
    async get(cacheKey, softTags) {
      const generation = getWriteGeneration(writeGenerations, cacheKey)
      const frontEntry = await front.get(cacheKey, softTags)

      if (frontEntry) {
        // Cache hit: serve immediately (in a microtask). A background reconcile
        // keeps the front in sync with the backing for the next read;
        // reconciles for the same key are serialized, so concurrent cache hits
        // don't hit the backing in parallel.
        scheduleBackgroundSync(cacheKey, () =>
          reconcileFrontFromBacking(
            front,
            backing,
            cacheKey,
            softTags,
            frontEntry,
            generation,
            writeGenerations
          )
        )

        return frontEntry
      }

      // Cold or evicted front entry: we pay the backing latency here (this is a
      // read that may legitimately surface a cold cache indicator). A miss
      // returns undefined and the "use cache" wrapper generates the entry and
      // writes it through both tiers via `set`.
      const backingEntry = await backing.get(cacheKey, softTags)

      if (!backingEntry) {
        return undefined
      }

      // Mirror this freshly read backing entry into the front so the next read
      // hits it. The mirror is serialized per key: if a sync is already
      // running, this chains after it, so the front converges to this read even
      // if the backing changed since that sync started.
      const [servedEntry, mirroredEntry] = cloneCacheEntry(backingEntry)
      scheduleBackgroundSync(cacheKey, () =>
        mirrorIntoFront(
          front,
          cacheKey,
          mirroredEntry,
          generation,
          writeGenerations
        )
      )

      return servedEntry
    },

    async set(cacheKey, pendingEntry) {
      writeGenerations.set(
        cacheKey,
        getWriteGeneration(writeGenerations, cacheKey) + 1
      )

      // Write through to both tiers. The entry's value stream is single-use, so
      // tee it into one entry per tier.
      const entry = await pendingEntry
      const [frontEntry, backingEntry] = cloneCacheEntry(entry)

      await Promise.all([
        front.set(cacheKey, Promise.resolve(frontEntry)),
        backing.set(cacheKey, Promise.resolve(backingEntry)),
      ])
    },
  }
}

function getWriteGeneration(
  writeGenerations: Map<string, number>,
  cacheKey: string
): number {
  return writeGenerations.get(cacheKey) ?? 0
}

/**
 * Releases an unused backing entry's value stream without awaiting the result.
 * The backing handler is user-configured, and it can return one branch of a
 * teed stream. `cancel()` on such a branch settles only after the sibling
 * branch is cancelled too, and the handler retains that sibling, so an await
 * here would hang the reconcile.
 */
function releaseEntryValue(entry: CacheEntry): void {
  void entry.value.cancel()
}

/**
 * After serving a cache hit from the front, consult the backing and mirror a
 * newer entry into the front for the next read. Runs in the background;
 * failures are non-fatal.
 */
async function reconcileFrontFromBacking(
  front: CacheHandler,
  backing: CacheHandler,
  cacheKey: string,
  softTags: string[],
  frontEntry: CacheEntry,
  generation: number,
  writeGenerations: Map<string, number>
): Promise<void> {
  try {
    const backingEntry = await backing.get(cacheKey, softTags)

    if (getWriteGeneration(writeGenerations, cacheKey) !== generation) {
      // A write started after this reconcile read the front. Its front entry
      // is newer than both `frontEntry` and whatever the backing returned, so
      // leave the front untouched and release the unused backing entry.
      if (backingEntry) {
        releaseEntryValue(backingEntry)
      }
      return
    }

    if (!backingEntry) {
      // The backing no longer has this entry (it was purged out-of-band). The
      // cache-handler interface has no per-key delete, so evict the front entry
      // by overwriting it with an already-expired copy: the next read sees a
      // front miss, falls through to the (also empty) backing, and the wrapper
      // regenerates. The entry we just served was the last stale read.
      await front.set(cacheKey, Promise.resolve(toExpiredEntry(frontEntry)))

      return
    }

    if (backingEntry.timestamp > frontEntry.timestamp) {
      await front.set(cacheKey, Promise.resolve(backingEntry))
    } else {
      // The front is already up to date, so the backing entry goes unused.
      releaseEntryValue(backingEntry)
    }
  } catch {
    // Background warming; failures are non-fatal.
  }
}

/**
 * Mirror a backing entry into the front.
 */
async function mirrorIntoFront(
  front: CacheHandler,
  cacheKey: string,
  entry: CacheEntry,
  generation: number,
  writeGenerations: Map<string, number>
): Promise<void> {
  try {
    if (getWriteGeneration(writeGenerations, cacheKey) !== generation) {
      // A write started after the backing read began. It is newer than `entry`,
      // so do not mirror the older backing entry over it.
      releaseEntryValue(entry)
      return
    }

    await front.set(cacheKey, Promise.resolve(entry))
  } catch {
    // Background warming; failures are non-fatal.
  }
}

/**
 * Build an already-expired copy of an entry, used to evict it from the front
 * handler (which has no per-key delete) once the backing no longer has it. The
 * default handler treats a negative `expire` as an eviction sentinel and
 * reports the entry as missing on the next read. A negative `expire` is used
 * rather than `0` because the dev front handler enforces a minimum retention,
 * so a `0` `expire` would be kept alive by that minimum instead of evicted. The
 * value is never read once the entry is evicted, but it must carry at least one
 * byte because the built-in LRU cache refuses to store size-0 entries.
 */
function toExpiredEntry(entry: CacheEntry): CacheEntry {
  return {
    ...entry,
    expire: -1,
    value: new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(1))
        controller.close()
      },
    }),
  }
}
