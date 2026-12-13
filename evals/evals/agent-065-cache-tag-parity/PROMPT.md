Fix all cache invalidation bugs in this Next.js Cache Components app:

1. Ensure every `revalidateTag` call invalidates a real cache tag produced by `cacheTag`.
2. Ensure Server Actions that immediately return refreshed data use read-your-own-writes invalidation (`updateTag`) instead of stale `revalidateTag(..., 'max')`.
3. Ensure `updateTag` is only called inside Server Actions, never inside Route Handlers.

Keep Cache Components enabled and finish with a production build.
