export class UseCacheTimeoutError extends Error {
  constructor(route: string) {
    super(
      `Route "${route}": ` +
        `A \`"use cache"\` function took too long during prerendering. The most common cause is passing unresolved request-specific arguments, such as \`params\` or \`searchParams\`, into the cached function. Resolve the data before calling the function and pass only the values you need.\nLearn more: https://nextjs.org/docs/messages/next-request-in-use-cache`
    )
  }
}

export class UseCacheDeadlockError extends Error {
  constructor(route: string) {
    super(
      `Route "${route}": ` +
        `A \`"use cache"\` function is awaiting a promise created outside it. The same call completed when run in isolation, so a module-scoped value (often a top-level \`Map\` used to dedupe fetches) is most likely blocking it. \`"use cache"\` already dedupes calls with the same arguments. Remove the surrounding dedupe layer.\nLearn more: https://nextjs.org/docs/messages/next-request-in-use-cache`
    )
  }
}

/**
 * Used purely as `cause` for the nested-dynamic cache error: its captured stack
 * points at the inner `"use cache"` invocation that propagated a dynamic cache
 * life up to the outer cache. Constructed eagerly in `cache()` while the caller
 * is still on the synchronous stack — see use-cache-wrapper.ts.
 */
export class NestedDynamicUseCacheError extends Error {
  constructor() {
    super(
      'This "use cache" has a dynamic cache life that was propagated to its parent.'
    )
    this.name = 'Nested dynamic "use cache"'
  }
}

/** Exported separately because tests assert on it */
export const UNEXPECTED_CACHE_MISS_MESSAGE = `Unexpected cache miss after cache warming phase during prerendering. A \`"use cache"\` result was not available in the final prerender, so it was left out of the prerendered output. One possible cause is arguments that differ between the cache warming phase and the final prerender phase (e.g. unstable array order), so check that arguments passed to cached functions are deterministic. If they are, please report this to Next.js with a reproduction.`

export class UnexpectedCacheMissError extends Error {
  constructor(route: string) {
    super(`Route "${route}": ` + UNEXPECTED_CACHE_MISS_MESSAGE)
  }
}
