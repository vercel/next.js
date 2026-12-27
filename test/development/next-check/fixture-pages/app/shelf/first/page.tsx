import Link from 'next/link'

export default function Page() {
  return (
    <main>
      <h1>First book, opened</h1>
      <Link href="/shelf">Back to the shelf</Link>
    </main>
  )
}
