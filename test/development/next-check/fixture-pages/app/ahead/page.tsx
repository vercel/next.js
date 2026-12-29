import Link from 'next/link'

export default function Page() {
  return (
    <main>
      <h1>Ahead</h1>
      <Link href="/shelf" prefetch={true}>
        Shelf
      </Link>
    </main>
  )
}
