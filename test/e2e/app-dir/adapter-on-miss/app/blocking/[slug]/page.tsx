import { Suspense } from 'react'
import { Caller } from '../../caller'
import { PrerenderDelay } from '../../prerender-delay'
import { PrerenderMarker } from '../../prerender-marker'

export const unstable_paramMatching = { slug: 'blocking' }

export function generateStaticParams() {
  return ['built-html', 'built-navigation'].map((slug) => ({ slug }))
}

export default async function Page({
  params,
}: {
  params: Promise<{ slug: string }>
}) {
  const { slug } = await params
  return (
    <>
      <p id="slug">{slug}</p>
      <PrerenderMarker path={'/blocking/' + slug} />
      <PrerenderDelay path={'/blocking/' + slug} />
      <Suspense fallback="Loading caller">
        <Caller />
      </Suspense>
    </>
  )
}
