import { Suspense } from 'react'
import { connection } from 'next/server'

async function Dynamic() {
  await connection()
  return <p>arrived</p>
}

// Nothing of the page shows until its data is there.
export default function Page() {
  return (
    <Suspense fallback={null}>
      <Dynamic />
    </Suspense>
  )
}
