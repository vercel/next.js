import type { WorkStore } from './app-render/work-async-storage.external'
import type { IncrementalCache } from './lib/incremental-cache'
import { getCacheHandlers } from './use-cache/handlers'

/** Run a callback, and execute any *new* revalidations added during its runtime. */
export async function withExecuteRevalidates<T>(
  store: WorkStore | undefined,
  callback: () => Promise<T>
): Promise<T> {
  if (!store) {
    return callback()
  }
  // If we executed any revalidates during the request, then we don't want to execute them again.
  // save the state so we can check if anything changed after we're done running callbacks.
  const savedRevalidationState = cloneRevalidationState(store)
  try {
    return await callback()
  } finally {
    // Check if we have any new revalidates, and if so, wait until they are all resolved.
    const newRevalidates = diffRevalidationState(
      savedRevalidationState,
      cloneRevalidationState(store)
    )
    await executeRevalidates(store, newRevalidates)
  }
}

export type RevalidationState = Required<
  Pick<
    WorkStore,
    'pendingRevalidatedTags' | 'pendingRevalidates' | 'pendingRevalidateWrites'
  >
>

export function cloneRevalidationState(store: WorkStore): RevalidationState {
  return {
    // revalidateTag updates revalidatedAt in place when the tag/profile already
    // exists, so snapshot the items as well as the array.
    pendingRevalidatedTags: store.pendingRevalidatedTags
      ? store.pendingRevalidatedTags.map((item) => ({ ...item }))
      : [],
    pendingRevalidates: { ...store.pendingRevalidates },
    pendingRevalidateWrites: store.pendingRevalidateWrites
      ? [...store.pendingRevalidateWrites]
      : [],
  }
}

function getRevalidatedTagKey({
  tag,
  profile,
}: RevalidationState['pendingRevalidatedTags'][number]): string {
  return JSON.stringify([tag, typeof profile, profile])
}

export function diffRevalidationState(
  prev: RevalidationState,
  curr: RevalidationState
): RevalidationState {
  const prevTagsWithProfile = new Map(
    prev.pendingRevalidatedTags.map(
      (item) => [getRevalidatedTagKey(item), item.revalidatedAt] as const
    )
  )
  const prevRevalidateWrites = new Set(prev.pendingRevalidateWrites)
  return {
    pendingRevalidatedTags: curr.pendingRevalidatedTags.filter((item) => {
      const previousRevalidatedAt = prevTagsWithProfile.get(
        getRevalidatedTagKey(item)
      )
      return (
        previousRevalidatedAt === undefined ||
        item.revalidatedAt > previousRevalidatedAt
      )
    }),
    pendingRevalidates: Object.fromEntries(
      Object.entries(curr.pendingRevalidates).filter(
        ([key, promise]) => prev.pendingRevalidates[key] !== promise
      )
    ),
    pendingRevalidateWrites: curr.pendingRevalidateWrites.filter(
      (promise) => !prevRevalidateWrites.has(promise)
    ),
  }
}

async function revalidateTags(
  tagsWithProfile: Array<{
    tag: string
    profile?: string | { expire?: number }
  }>,
  incrementalCache: IncrementalCache | undefined,
  workStore?: WorkStore
): Promise<void> {
  if (tagsWithProfile.length === 0) {
    return
  }

  const handlers = getCacheHandlers() ?? []
  const promises: Promise<void>[] = []

  // Group tags by profile for batch processing
  const tagsByProfile = new Map<
    | string
    | { stale?: number; revalidate?: number; expire?: number }
    | undefined,
    string[]
  >()

  for (const item of tagsWithProfile) {
    const profile = item.profile
    // Find existing profile by comparing values
    let existingKey = undefined
    for (const [key] of tagsByProfile) {
      if (
        typeof key === 'string' &&
        typeof profile === 'string' &&
        key === profile
      ) {
        existingKey = key
        break
      }
      if (
        typeof key === 'object' &&
        typeof profile === 'object' &&
        JSON.stringify(key) === JSON.stringify(profile)
      ) {
        existingKey = key
        break
      }
      if (key === profile) {
        existingKey = key
        break
      }
    }

    const profileKey = existingKey || profile
    if (!tagsByProfile.has(profileKey)) {
      tagsByProfile.set(profileKey, [])
    }
    tagsByProfile.get(profileKey)!.push(item.tag)
  }

  // Process each profile group
  for (const [profile, tagsForProfile] of tagsByProfile) {
    // Look up the cache profile from workStore if available
    let durations: { expire?: number } | undefined

    if (profile) {
      let cacheLife:
        | { stale?: number; revalidate?: number; expire?: number }
        | undefined

      if (typeof profile === 'object') {
        // Profile is already a cacheLife configuration object
        cacheLife = profile
      } else if (typeof profile === 'string') {
        // Profile is a string key, look it up in workStore
        cacheLife = workStore?.cacheLifeProfiles[profile]

        if (!cacheLife) {
          throw new Error(
            `Invalid profile provided "${profile}" must be configured under cacheLife in next.config or be "max"`
          )
        }
      }

      if (cacheLife) {
        durations = {
          expire: cacheLife.expire,
        }
      }
    }
    // If profile is not found and not 'max', durations will be undefined
    // which will trigger immediate expiration in the cache handler

    for (const handler of handlers) {
      if (profile) {
        promises.push(handler.updateTags?.(tagsForProfile, durations))
      } else {
        promises.push(handler.updateTags?.(tagsForProfile))
      }
    }

    if (incrementalCache) {
      promises.push(incrementalCache.revalidateTag(tagsForProfile, durations))
    }
  }

  await Promise.all(promises)
}

function hasOwnKeys(obj: Record<string, unknown>): boolean {
  for (const key in obj) {
    if (Object.prototype.hasOwnProperty.call(obj, key)) {
      return true
    }
  }
  return false
}

export function hasPendingRevalidations(store: WorkStore): boolean {
  return (
    (store.pendingRevalidatedTags !== undefined &&
      store.pendingRevalidatedTags.length > 0) ||
    (store.pendingRevalidateWrites !== undefined &&
      store.pendingRevalidateWrites.length > 0) ||
    (store.pendingRevalidates !== undefined &&
      hasOwnKeys(store.pendingRevalidates))
  )
}

export function executeRevalidates(
  workStore: WorkStore,
  state?: RevalidationState
): false | Promise<void> {
  const pendingRevalidatedTags =
    state !== undefined
      ? state.pendingRevalidatedTags
      : workStore.pendingRevalidatedTags
  const pendingRevalidates =
    state !== undefined
      ? state.pendingRevalidates
      : workStore.pendingRevalidates
  const pendingRevalidateWrites =
    state !== undefined
      ? state.pendingRevalidateWrites
      : workStore.pendingRevalidateWrites

  const hasTags =
    pendingRevalidatedTags !== undefined && pendingRevalidatedTags.length > 0
  const hasWrites =
    pendingRevalidateWrites !== undefined && pendingRevalidateWrites.length > 0
  const hasPending =
    pendingRevalidates !== undefined && hasOwnKeys(pendingRevalidates)

  if (!hasTags && !hasWrites && !hasPending) {
    return false
  }

  const promises: Promise<unknown>[] = []

  if (hasTags) {
    promises.push(
      revalidateTags(
        pendingRevalidatedTags,
        workStore.incrementalCache,
        workStore
      )
    )
  }

  if (hasPending) {
    promises.push(...Object.values(pendingRevalidates))
  }

  if (hasWrites) {
    promises.push(...pendingRevalidateWrites)
  }

  return Promise.all(promises).then(() => undefined)
}
