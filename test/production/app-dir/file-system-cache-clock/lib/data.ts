import { unstable_cache } from 'next/cache'

// The path is part of the fetch URL, so every route and slug has its own
// fetch cache entry. The revalidate interval also sets the cache lifetime of
// the ISR routes that call this.
export async function getData(path: string) {
  const res = await fetch(`${process.env.DATA_SERVICE_URL}/${path}`, {
    next: { tags: ['data'], revalidate: 3600 },
  })
  return res.text()
}

// The same data, cached by unstable_cache instead of the fetch cache.
export const getCachedData = unstable_cache(
  async (path: string) => {
    const res = await fetch(`${process.env.DATA_SERVICE_URL}/${path}`, {
      cache: 'no-store',
    })
    return res.text()
  },
  ['data'],
  { tags: ['data'], revalidate: 3600 }
)
