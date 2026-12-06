import Link from 'next/link'

export default function HomePage() {
  return (
    <main>
      <h1>Home</h1>
      <p>
        <Link href="/items">Go to Items</Link>
      </p>
    </main>
  )
}
