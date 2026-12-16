import { cacheLife } from 'next/cache'

export async function getShortStaleValue() {
  'use cache'
  cacheLife({ stale: 29, revalidate: 60, expire: 600 })
  return 'short stale'
}
