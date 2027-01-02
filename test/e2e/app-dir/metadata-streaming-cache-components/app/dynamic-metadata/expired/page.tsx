import { cacheTag } from 'next/cache'
import { connection } from 'next/server'
import { Suspense } from 'react'

async function getCachedToken() {
  'use cache'

  cacheTag('metadata-streaming-cache-components:dynamic-metadata-expired')

  return `${Date.now()}-${Math.random()}`
}

async function DynamicContent() {
  await connection()
  return <div id="dynamic-content">dynamic content</div>
}

export default async function Page() {
  return (
    <div>
      <p id="token">{await getCachedToken()}</p>
      <Suspense fallback={<p>loading...</p>}>
        <DynamicContent />
      </Suspense>
    </div>
  )
}

export async function generateMetadata() {
  await connection()
  return {
    title: 'dynamic-metadata - expired',
    description: `dynamic metadata expired - ${Math.random()}`,
  }
}
