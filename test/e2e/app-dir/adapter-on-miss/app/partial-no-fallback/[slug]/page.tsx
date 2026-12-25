import { Suspense } from 'react'
import { Caller } from '../../caller'
import { PrerenderDelay } from '../../prerender-delay'
import { PrerenderMarker } from '../../prerender-marker'

export const instant = false

export function generateStaticParams() {
  return [{ slug: 'built' }]
}

export default async function Page({
  params,
}: {
  params: Promise<{ slug: string }>
}) {
  // Reading an unbuilt parameter outside Suspense leaves the generic template
  // empty. Once the parameter is known, a prerender can produce a shell with
  // only the caller's cookie-dependent content left to resume.
  const { slug } = await params
  return (
    <>
      <PrerenderMarker path={'/partial-no-fallback/' + slug} />
      <PrerenderDelay path={'/partial-no-fallback/' + slug} />
      <Suspense fallback="Loading caller">
        <Caller />
      </Suspense>
    </>
  )
}
