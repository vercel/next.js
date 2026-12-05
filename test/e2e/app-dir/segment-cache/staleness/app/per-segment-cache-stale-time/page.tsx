import { Suspense } from 'react'
import { cacheLife } from 'next/cache'

async function Content() {
  'use cache'
  await new Promise((resolve) => setTimeout(resolve, 0))
  cacheLife({ stale: 2 * 60 })
  return <main>Short-lived cached content</main>
}

export default function Page() {
  return (
    <Suspense fallback="Loading...">
      <Content />
    </Suspense>
  )
}
