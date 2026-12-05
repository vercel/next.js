import { unstable_cache } from 'next/cache'

const getCachedValue = unstable_cache(
  async () => `isr:${Date.now()}`,
  ['adapter-cache-entry-v2-isr'],
  { revalidate: 60 }
)

export default async function IsrPage() {
  const value = await getCachedValue()
  return <p id="page">{value}</p>
}
