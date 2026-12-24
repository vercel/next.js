import { Suspense } from 'react'
import { Caller } from '../../caller'
import { PrerenderDelay } from '../../prerender-delay'
import { PrerenderMarker } from '../../prerender-marker'

export function generateStaticParams() {
  return ['built-html', 'built-navigation'].map((variant) => ({ variant }))
}

async function Content({ params }: { params: Promise<{ variant: string }> }) {
  const { variant } = await params
  return (
    <>
      <PrerenderMarker path={'/partial/' + variant} />
      <PrerenderDelay path={'/partial/' + variant} />
      <Suspense fallback="Loading caller">
        <Caller />
      </Suspense>
    </>
  )
}

export default function Page(props: { params: Promise<{ variant: string }> }) {
  return (
    <>
      <h1>Partial page</h1>
      <Suspense fallback="Loading variant">
        <Content {...props} />
      </Suspense>
    </>
  )
}
