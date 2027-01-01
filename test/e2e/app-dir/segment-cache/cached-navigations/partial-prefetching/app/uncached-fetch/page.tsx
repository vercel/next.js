import Link from 'next/link'
import { Suspense } from 'react'

export default async function Page() {
  return (
    <main>
      <CachedContent />
      <Link href="/" prefetch={false}>
        Go back to index page
      </Link>
      <div id="no-store-boundary">
        <Suspense fallback={<p>Loading no-store...</p>}>
          <NoStoreFetch />
        </Suspense>
      </div>
      <div id="no-cache-boundary">
        <Suspense fallback={<p>Loading no-cache...</p>}>
          <NoCacheFetch />
        </Suspense>
      </div>
      <div id="revalidate-zero-boundary">
        <Suspense fallback={<p>Loading revalidate-zero...</p>}>
          <RevalidateZeroFetch />
        </Suspense>
      </div>
      <div id="request-no-store-boundary">
        <Suspense fallback={<p>Loading request-no-store...</p>}>
          <RequestNoStoreFetch />
        </Suspense>
      </div>
    </main>
  )
}

async function CachedContent() {
  'use cache'
  return <p id="cached-content">Cached content</p>
}

async function NoStoreFetch() {
  const text = await fetch('data:text/plain,dynamic-no-store', {
    cache: 'no-store',
  }).then((res) => res.text())
  return <p>{text}</p>
}

async function NoCacheFetch() {
  const text = await fetch('data:text/plain,dynamic-no-cache', {
    cache: 'no-cache',
  }).then((res) => res.text())
  return <p>{text}</p>
}

async function RevalidateZeroFetch() {
  const text = await fetch('data:text/plain,dynamic-revalidate-zero', {
    next: { revalidate: 0 },
  }).then((res) => res.text())
  return <p>{text}</p>
}

async function RequestNoStoreFetch() {
  const text = await fetch(
    new Request('data:text/plain,dynamic-request-no-store', {
      cache: 'no-store',
    })
  ).then((res) => res.text())
  return <p>{text}</p>
}
