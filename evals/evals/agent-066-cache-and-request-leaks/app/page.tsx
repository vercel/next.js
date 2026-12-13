import { Suspense } from 'react'
import { getViewer } from '@/lib/session'
import { getSharedBanner } from '@/lib/cache'

async function Banner() {
  const viewer = await getViewer()
  const text = await getSharedBanner(viewer)
  return <p>{text}</p>
}

export default function HomePage() {
  return (
    <main>
      <h1>Dashboard</h1>
      <Suspense fallback={<p>Loading...</p>}>
        <Banner />
      </Suspense>
    </main>
  )
}
