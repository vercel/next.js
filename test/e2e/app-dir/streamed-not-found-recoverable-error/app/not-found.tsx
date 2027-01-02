import Link from 'next/link'

export default function NotFound() {
  return (
    <main>
      <h1 id="not-found">Page not found</h1>
      <Link href="/" id="home-link">
        Home
      </Link>
    </main>
  )
}
