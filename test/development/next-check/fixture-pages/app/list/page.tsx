import { Suspense } from 'react'
import Link from 'next/link'
import { getNotes } from '../data'

async function List({
  searchParams,
}: {
  searchParams: Promise<{ tag?: string }>
}) {
  const { tag } = await searchParams
  const notes = await getNotes(tag)
  return (
    <ul>
      {notes.map((note) => (
        <li key={note}>{note}</li>
      ))}
    </ul>
  )
}

export default function Page({
  searchParams,
}: {
  searchParams: Promise<{ tag?: string }>
}) {
  return (
    <main>
      <h1>List</h1>
      <Link href="/list?tag=a">Tag a</Link>
      <Suspense fallback={<p>Loading list</p>}>
        <List searchParams={searchParams} />
      </Suspense>
    </main>
  )
}
