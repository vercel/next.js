import { PrerenderDelay } from '../../../prerender-delay'
import { PrerenderMarker } from '../../../prerender-marker'

export const ensureStatic = 'navigation'

export function generateStaticParams() {
  return [{ slug: 'built' }]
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
      <PrerenderMarker
        path={'/ensure-static-navigation/empty-fallback/' + slug}
      />
      <PrerenderDelay
        path={'/ensure-static-navigation/empty-fallback/' + slug}
      />
    </>
  )
}
