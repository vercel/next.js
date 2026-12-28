import Link from 'next/link'
import { connection } from 'next/server'
import { Suspense } from 'react'

export default async function Page() {
  return (
    <main>
      <CachedContent />
      <Link href="/" prefetch={false}>
        Go back to index page
      </Link>
      <div id="connection-boundary">
        <Suspense fallback={<p>Loading connection...</p>}>
          <ConnectionContent />
        </Suspense>
      </div>
    </main>
  )
}

async function CachedContent() {
  'use cache'
  return <p id="cached-content">Cached content</p>
}

async function ConnectionContent() {
  await connection()
  return <p>Dynamic content</p>
}
