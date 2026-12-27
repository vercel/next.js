import { Suspense } from 'react'
import Link from 'next/link'

async function getBooks() {
  'use cache'
  return ['First book', 'Second book']
}

// The books are cached, and still not in what a link here prefetches.
async function Books({
  searchParams,
}: {
  searchParams: Promise<{ sort?: string }>
}) {
  const { sort } = await searchParams
  const books = await getBooks()
  return (
    <>
      {(sort === 'last' ? books.toReversed() : books).map((book) => (
        <p key={book}>{book}</p>
      ))}
    </>
  )
}

export default function Page({
  searchParams,
}: {
  searchParams: Promise<{ sort?: string }>
}) {
  return (
    <main>
      <Link href="/shelf/first">Open the first</Link>
      <Suspense fallback={<p>Loading books</p>}>
        <Books searchParams={searchParams} />
      </Suspense>
    </main>
  )
}
