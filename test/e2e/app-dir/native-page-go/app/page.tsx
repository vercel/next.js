import Link from 'next/link'

export default function Home() {
  return (
    <main>
      <h1>TSX Home</h1>
      <Link href="/go">to go page</Link>
      <Link href="/photo/42">to photo</Link>
    </main>
  )
}
