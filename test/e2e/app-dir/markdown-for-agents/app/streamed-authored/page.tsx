import { Suspense } from 'react'
import { connection } from 'next/server'

async function DynamicSection() {
  await connection()
  return <p>Dynamic section rendered at request time</p>
}

export default function Page() {
  return (
    <>
      <h1>Streamed authored</h1>
      <Suspense fallback={<p>Loading dynamic section</p>}>
        <DynamicSection />
      </Suspense>
    </>
  )
}
