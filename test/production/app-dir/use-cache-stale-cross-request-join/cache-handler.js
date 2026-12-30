const entriesByCacheKey = new Map()
const invalidatedAtByTag = new Map()

function wasInvalidatedAfterEntryWasStored(entry) {
  return entry.tags.some(
    (tag) => (invalidatedAtByTag.get(tag) ?? 0) > entry.timestamp
  )
}

module.exports = {
  async get(cacheKey) {
    const entry = entriesByCacheKey.get(cacheKey)
    if (!entry) return undefined

    const isStale = wasInvalidatedAfterEntryWasStored(entry)
    if (isStale && process.env.TEST_COORDINATOR_URL) {
      // Block on an explicit coordinator HTTP response until the test confirms
      // concurrent ISR revalidation requests have joined the pending read.
      await fetch(`${process.env.TEST_COORDINATOR_URL}/hold-stale-get`)
    }

    return {
      ...entry,
      revalidate: isStale ? -1 : entry.revalidate,
      value: new Blob([entry.value]).stream(),
    }
  },

  async set(cacheKey, pendingEntry) {
    const entry = await pendingEntry
    const value = new Uint8Array(await new Response(entry.value).arrayBuffer())
    entriesByCacheKey.set(cacheKey, { ...entry, value })
  },

  async refreshTags() {},

  async getExpiration(tags) {
    return Math.max(0, ...tags.map((tag) => invalidatedAtByTag.get(tag) ?? 0))
  },

  async updateTags(tags) {
    const now = Date.now()
    for (const tag of tags) {
      invalidatedAtByTag.set(tag, now)
    }
  },
}
