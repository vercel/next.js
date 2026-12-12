import { Suspense } from 'react'
import Link from 'next/link'
import { connection } from 'next/server'
import { Refresh } from './refresh'

async function RenderedAt() {
  await connection()
  // Keep the refresh request in flight long enough to leave the document.
  await new Promise<void>((resolve) => setTimeout(resolve, 1500))
  return <p id="rendered-at">{Date.now()}</p>
}

export default function Page() {
  return (
    <>
      <Refresh />
      <Link href="/target" prefetch={false}>
        Target
      </Link>
      <Suspense>
        <RenderedAt />
      </Suspense>
    </>
  )
}
