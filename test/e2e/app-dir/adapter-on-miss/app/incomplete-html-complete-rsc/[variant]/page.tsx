import { Suspense } from 'react'
import { PrerenderDelay } from '../../prerender-delay'
import { PrerenderMarker } from '../../prerender-marker'
import { ClientHole } from '../client'

export function generateStaticParams() {
  return ['built-html', 'built-navigation'].map((variant) => ({ variant }))
}

export default async function Page({
  params,
}: {
  params: Promise<{ variant: string }>
}) {
  const { variant } = await params
  return (
    <>
      <PrerenderMarker path={'/incomplete-html-complete-rsc/' + variant} />
      <PrerenderDelay path={'/incomplete-html-complete-rsc/' + variant} />
      <Suspense fallback={<p id="client-fallback">Loading client</p>}>
        <ClientHole />
      </Suspense>
    </>
  )
}
