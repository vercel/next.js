import { Suspense } from 'react'
import type { Metadata } from 'next'
import { cacheLife } from 'next/cache'
import { connection } from 'next/server'

export const metadata: Metadata = {
  title: 'Bot revalidation',
}

async function CachedTime() {
  'use cache'
  // Short revalidate period so the prerendered shell becomes stale quickly.
  cacheLife({ stale: 30, revalidate: 2, expire: 600 })
  return <p id="cached-time">{new Date().toISOString()}</p>
}

async function Dynamic() {
  await connection()
  return <p id="dynamic">dynamic</p>
}

export default function Page() {
  return (
    <main>
      <h1>Hello</h1>
      <CachedTime />
      <Suspense fallback={null}>
        <Dynamic />
      </Suspense>
    </main>
  )
}
