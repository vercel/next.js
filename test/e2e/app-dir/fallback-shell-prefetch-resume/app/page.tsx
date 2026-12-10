import Link from 'next/link'

export default function Home() {
  return (
    <main>
      <Link id="listing-link" href="/listing">
        Listing
      </Link>
    </main>
  )
}
