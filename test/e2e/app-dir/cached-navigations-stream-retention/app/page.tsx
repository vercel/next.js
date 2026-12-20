import Link from 'next/link'

export default function HomePage() {
  return (
    <main>
      <h1>Home</h1>
      <Link href="/large-shell" prefetch={false}>
        Go to large shell
      </Link>
    </main>
  )
}
