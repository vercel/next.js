import { Suspense } from 'react'
import { cacheLife } from 'next/cache'

async function Content() {
  'use cache'
  await new Promise((resolve) => setTimeout(resolve, 0))
  cacheLife({ stale: 4 * 60 })
  return <aside>Long-lived cached content</aside>
}

export default function Sidebar() {
  return (
    <Suspense fallback="Loading...">
      <Content />
    </Suspense>
  )
}
