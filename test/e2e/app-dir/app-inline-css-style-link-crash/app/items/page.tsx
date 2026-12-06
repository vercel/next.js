import Link from 'next/link'

export default function ItemsIndexPage() {
  return (
    <main>
      <h1>Items</h1>
      <p>
        <Link href="/items/1" prefetch={true}>
          Open Item 1
        </Link>
      </p>
    </main>
  )
}
