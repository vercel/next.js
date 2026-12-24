import { getCaller } from '../../caller'
import { PrerenderDelay } from '../../prerender-delay'
import { PrerenderMarker } from '../../prerender-marker'
import { IgnorePromise } from '../ignore-promise'

export const instant = false

export function generateStaticParams() {
  return [{ slug: 'built' }]
}

export default async function Page({
  params,
}: {
  params: Promise<{ slug: string }>
}) {
  // An unbuilt slug has no generic fallback. Once it is known, HTML can finish
  // because IgnorePromise never reads the caller's cookie-dependent promise.
  // RSC still includes that promise and needs a request-time continuation.
  const { slug } = await params
  return (
    <>
      <PrerenderMarker path={'/complete-html-dynamic-rsc/' + slug} />
      <PrerenderDelay path={'/complete-html-dynamic-rsc/' + slug} />
      <IgnorePromise promise={getCaller()} />
    </>
  )
}
