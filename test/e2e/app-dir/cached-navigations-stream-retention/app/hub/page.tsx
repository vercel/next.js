import Link from 'next/link'
import { Suspense } from 'react'

type Props = {
  searchParams: Promise<{ id?: string | string[] }>
}

async function StreamRetentionLink({ searchParams }: Props) {
  const { id } = await searchParams
  if (typeof id !== 'string' || id.length === 0) {
    return null
  }
  return (
    <Link
      id="go-stream-retention"
      href={{ pathname: '/stream-retention', query: { id } }}
      prefetch={false}
    >
      Go to stream retention
    </Link>
  )
}

export default function HubPage({ searchParams }: Props) {
  return (
    <main>
      <h1>Hub</h1>
      <Link id="go-large-shell" href="/large-shell" prefetch={false}>
        Return to large shell
      </Link>
      <Suspense fallback={null}>
        <StreamRetentionLink searchParams={searchParams} />
      </Suspense>
    </main>
  )
}
