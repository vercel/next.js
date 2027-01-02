import { Suspense } from 'react'
import { connection } from 'next/server'
import { getCachedValue } from '../../cached'

async function DynamicPeek({ params }: { params: Promise<{ slug: string }> }) {
  await connection()
  const { slug } = await params
  return <p id="peek">{await getCachedValue(slug)}</p>
}

export default function DynamicPeekPage({
  params,
}: {
  params: Promise<{ slug: string }>
}) {
  return (
    <Suspense fallback={null}>
      <DynamicPeek params={params} />
    </Suspense>
  )
}
