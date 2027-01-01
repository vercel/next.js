import { Suspense } from 'react'
import { connection } from 'next/server'

async function getCachedClient() {
  'use cache: remote'
  // The client component is only reachable through this dynamic import, so its
  // client reference proxy lives in an async chunk that is only loaded when
  // this function actually runs (i.e. on a cache miss).
  const { Client } = await import('./client')
  return <Client text={`cached at ${Date.now()}`} />
}

async function Dynamic() {
  await connection()
  return getCachedClient()
}

export default function Page() {
  return (
    <main>
      <Suspense fallback={<p id="fallback">loading</p>}>
        <Dynamic />
      </Suspense>
    </main>
  )
}
