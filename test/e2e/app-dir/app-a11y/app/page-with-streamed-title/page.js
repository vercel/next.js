import { connection } from 'next/server'
import { Suspense } from 'react'

export async function generateMetadata() {
  await connection()
  await new Promise((resolve) => setTimeout(resolve, 800))
  return { title: 'Streamed page title' }
}

async function RequestContent() {
  await connection()
  return null
}

export default function Page() {
  return (
    <>
      <h1>Heading before metadata</h1>
      <Suspense>
        <RequestContent />
      </Suspense>
    </>
  )
}
