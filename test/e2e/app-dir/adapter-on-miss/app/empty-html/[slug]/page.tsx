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
  const { slug } = await params
  // Caller is outside Suspense, leaving no HTML shell. Cache entries will still
  // be retained in Resume Data Cache produced by the prerender.
  return (
    <>
      <PrerenderMarker path={'/empty-html/' + slug} />
      <PrerenderDelay path={'/empty-html/' + slug} />
      <Caller />
    </>
  )
}
