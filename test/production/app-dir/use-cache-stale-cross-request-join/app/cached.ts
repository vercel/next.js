import { cacheLife, cacheTag } from 'next/cache'

let renderCount = 0

export async function getCachedValue(slug: string) {
  'use cache'
  cacheTag('all-slugs')
  cacheLife('days')
  renderCount += 1
  return `${slug}:${renderCount}`
}
