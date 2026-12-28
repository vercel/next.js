import { cacheLife, cacheTag } from 'next/cache'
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

async function Value({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params
  return <p id="value">{await getValue(slug)}</p>
}

export default function Page({
  params,
}: {
  params: Promise<{ slug: string }>
}) {
  return (
    <Suspense fallback={<p>Loading value...</p>}>
      <Value params={params} />
    </Suspense>
  )
}
