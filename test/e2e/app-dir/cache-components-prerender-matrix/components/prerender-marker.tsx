import { randomUUID } from 'node:crypto'
import { cacheLife } from 'next/cache'

// The handler does not retain this result. Repeated UUIDs therefore identify
// data saved in a prerender, rather than a separate function-cache hit.
export async function readPrerenderId(key: string) {
  'use cache: prerender-marker'
  cacheLife('max')
  return { key, uuid: randomUUID() }
}

export async function PrerenderMarker({
  params,
}: {
  params?: Promise<{ lang: string; category: string }>
}) {
  // Never read the excluded id. Layout params contain only the segments up
  // to that layout; page params would also wait for the unresolved id.
  let key = 'dynamic'
  if (params) {
    const { lang, category } = await params
    key = `${lang}/${category}`
  }
  const marker = await readPrerenderId(key)
  return (
    <span id="prerender-id" data-key={marker.key}>
      {marker.uuid}
    </span>
  )
}
