import Link from 'next/link'

export default function HomePage() {
  return (
    <main id="home-page">
      <h1>Home</h1>
      <Link id="link-missing-error" href="/errors/999999">
        Missing error
      </Link>
    </main>
  )
}
