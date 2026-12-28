import { cacheLife, cacheTag } from 'next/cache'
import { PHASE_PRODUCTION_BUILD } from 'next/constants'
import { Suspense } from 'react'

export function generateStaticParams() {
  return [{ slug: 'first' }, { slug: 'second' }]
}

async function getValue(slug: string) {
  'use cache'
  cacheLife('max')
  cacheTag(`param-value:${slug}`)
  return crypto.randomUUID()
}

async function Value({ slug }: { slug: string }) {
  const phase =
    process.env.NEXT_PHASE === PHASE_PRODUCTION_BUILD ? 'build' : 'runtime'
  return (
    <p id="value" data-phase={phase}>
      {await getValue(slug)}
    </p>
  )
}

export default function Page({
  params,
}: {
  params: Promise<{ slug: string }>
}) {
  return (
    <Suspense fallback={<p>Loading value...</p>}>
      {params.then(({ slug }) => (
        <Value slug={slug} />
      ))}
    </Suspense>
  )
}
