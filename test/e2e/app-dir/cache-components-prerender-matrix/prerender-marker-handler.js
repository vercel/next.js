// @ts-check

// The marker may survive in a prerender's resume data, but never in an
// independent function-cache entry shared by unrelated prerenders.
/** @type {import('next/cache').CacheHandler} */
module.exports = {
  async get() {
    return undefined
  },
  async set(_key, pendingEntry) {
    const { value } = await pendingEntry
    await value.pipeTo(new WritableStream())
  },
  async refreshTags() {},
  async getExpiration() {
    return 0
  },
  async updateTags() {},
}
