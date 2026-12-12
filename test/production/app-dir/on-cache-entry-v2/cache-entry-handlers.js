// @ts-check

/**
 * Passes the adapter callbacks named by the `x-cache-entry-callbacks` request
 * header (`onCacheEntry`, `onCacheEntryV2` or `both`) and records each
 * invocation in the `x-cache-entry-calls` response header.
 *
 * @param {import('http').ServerResponse} res
 * @returns {{
 *   onCacheEntry: import('next/dist/server/request-meta').OnCacheEntryHandler | undefined,
 *   onCacheEntryV2: import('next/dist/server/request-meta').OnCacheEntryHandler | undefined
 * }}
 */
module.exports = (res) => {
  const callbacks = res.req.headers['x-cache-entry-callbacks']

  /**
   * @param {string} name
   * @returns {import('next/dist/server/request-meta').OnCacheEntryHandler}
   */
  const record = (name) => (cacheEntry, meta) => {
    const calls = res.getHeader('x-cache-entry-calls')
    const call = `${name} ${cacheEntry.value?.kind} ${meta.url}`
    res.setHeader('x-cache-entry-calls', calls ? `${calls}, ${call}` : call)
    // Let Next.js send the response.
    return false
  }

  return {
    onCacheEntry:
      callbacks === 'onCacheEntry' || callbacks === 'both'
        ? record('onCacheEntry')
        : undefined,
    onCacheEntryV2:
      callbacks === 'onCacheEntryV2' || callbacks === 'both'
        ? record('onCacheEntryV2')
        : undefined,
  }
}
