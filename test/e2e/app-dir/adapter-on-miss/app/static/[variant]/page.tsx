import { PrerenderDelay } from '../../prerender-delay'
import { PrerenderMarker } from '../../prerender-marker'

export function generateStaticParams() {
  return ['built-html', 'built-navigation', 'built-prefetch'].map(
    (variant) => ({ variant })
  )
}

export default async function Page({
  params,
}: {
  params: Promise<{ variant: string }>
}) {
  const { variant } = await params
  return (
    <>
      <PrerenderMarker path={'/static/' + variant} />
      <PrerenderDelay path={'/static/' + variant} />
    </>
  )
}
