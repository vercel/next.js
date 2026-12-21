import { Suspense } from 'react'
import dynamic from 'next/dynamic'
import { connection } from 'next/server'

// The client component is only reachable through `next/dynamic`, so its client
// reference proxy lives in an async chunk that is only loaded when the dynamic
// component renders (i.e. on a cache miss).
const DynamicClient = dynamic(() => import('./dynamic-client'))

async function getCachedClient() {
  'use cache: remote'
  return <DynamicClient text={`dynamic cached at ${Date.now()}`} />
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
