import { Suspense } from 'react'
import { connection } from 'next/server'

export async function generateMetadata() {
  await connection()
  return { title: 'Dynamic metadata' }
}

async function Dynamic() {
  await connection()
  return <p>Dynamic content</p>
}

export default function Page() {
  return (
    <>
      <h1>Dynamic body</h1>
      <Suspense fallback={<p>Loading...</p>}>
        <Dynamic />
      </Suspense>
    </>
  )
}
