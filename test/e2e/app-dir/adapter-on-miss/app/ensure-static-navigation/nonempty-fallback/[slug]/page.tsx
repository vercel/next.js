import { Suspense } from 'react'
import { PrerenderDelay } from '../../../prerender-delay'
import { PrerenderMarker } from '../../../prerender-marker'

export const ensureStatic = 'navigation'

export function generateStaticParams() {
  return [{ slug: 'built' }]
}

async function Content({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params
  return (
    <>
      <p id="slug">{slug}</p>
      <PrerenderMarker
        path={'/ensure-static-navigation/nonempty-fallback/' + slug}
      />
      <PrerenderDelay
        path={'/ensure-static-navigation/nonempty-fallback/' + slug}
      />
    </>
  )
}

export default function Page(props: { params: Promise<{ slug: string }> }) {
  return (
    <>
      <h1>Nonempty generic fallback</h1>
      <Suspense fallback={<p id="params-fallback">Loading slug</p>}>
        <Content {...props} />
      </Suspense>
    </>
  )
}
