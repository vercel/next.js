import { connection } from 'next/server'
import { Suspense } from 'react'

export async function generateMetadata() {
  await connection()
  // Resolve the title noticeably after the page content has committed.
  await new Promise((resolve) => setTimeout(resolve, 1000))
  return {
    title: 'Async title',
  }
}

async function Heading() {
  await connection()
  return <h1>Async heading</h1>
}

export default function Page() {
  return (
    <Suspense fallback={<p>Loading heading</p>}>
      <Heading />
    </Suspense>
  )
}
