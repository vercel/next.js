import Link from 'next/link'
import { connection } from 'next/server'
import { RefreshButton } from './refresh-button'

export default async function Page() {
  await connection()
  // A short delay so that a refetch always produces a different timestamp.
  await new Promise((resolve) => setTimeout(resolve, 100))

  return (
    <main>
      <h1 id="refresh-a-timestamp">
        A rendered at {new Date().toISOString()}
      </h1>
      <Link href="/refresh-b" prefetch={false}>
        Go to B
      </Link>
      <RefreshButton />
    </main>
  )
}
