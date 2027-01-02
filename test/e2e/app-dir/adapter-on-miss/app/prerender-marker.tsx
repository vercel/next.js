import { randomUUID } from 'node:crypto'
import { cacheLife } from 'next/cache'
import { PHASE_PRODUCTION_BUILD } from 'next/constants'

async function readPrerenderId(path: string) {
  'use cache: prerender-marker'
  cacheLife('max')
  return {
    path,
    uuid: randomUUID(),
    phase:
      process.env.NEXT_PHASE === PHASE_PRODUCTION_BUILD ? 'build' : 'runtime',
  }
}

export async function PrerenderMarker({ path }: { path: string }) {
  // The handler never stores the UUID. A repeated value must come from
  // a prerender's resume data, rather than an independent cache entry.
  const marker = await readPrerenderId(path)
  return (
    <span id="prerender-id" data-path={marker.path} data-phase={marker.phase}>
      {marker.uuid}
    </span>
  )
}
