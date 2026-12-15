// Deploy variants share a project. Scope both the cache key and tag to the variant.
export function itemTag(slug: string) {
  return `otel-span-end:${process.env.PARTIAL_PREFETCHING}:${process.env.ENABLE_OTEL}:${slug}`
}
