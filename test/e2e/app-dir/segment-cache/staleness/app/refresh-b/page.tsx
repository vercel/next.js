import Link from 'next/link'
import { connection } from 'next/server'

export default async function Page() {
  await connection()
  // A short delay so that a refetch always produces a different timestamp.
  await new Promise((resolve) => setTimeout(resolve, 100))

  return (
    <main>
      <h1 id="refresh-b-timestamp">
        B rendered at {new Date().toISOString()}
      </h1>
      <Link href="/refresh-a" prefetch={false}>
        Go to A
      </Link>
    </main>
  )
}
