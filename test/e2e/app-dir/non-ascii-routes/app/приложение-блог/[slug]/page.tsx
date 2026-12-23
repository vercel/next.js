import { Suspense } from 'react'
import { connection } from 'next/server'

async function Slug({ params }: { params: Promise<{ slug: string }> }) {
  // Render at request time.
  await connection()
  const { slug } = await params
  // App Router params are percent-encoded; decode for display.
  return <p id="page">app dynamic {decodeURIComponent(slug)}</p>
}

export default function Page({
  params,
}: {
  params: Promise<{ slug: string }>
}) {
  return (
    <Suspense fallback={<p>loading</p>}>
      <Slug params={params} />
    </Suspense>
  )
}
