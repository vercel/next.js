import { Suspense } from 'react'
import { connection } from 'next/server'
import { ClientValue } from './client-value'

// Render at request time so that the standalone server runs React Flight
// instead of serving prerendered output.
async function Dynamic() {
  await connection()
  return (
    <>
      <p id="server">server rendered</p>
      <ClientValue />
    </>
  )
}

export default function Page() {
  return (
    <main>
      <Suspense fallback={<p>loading</p>}>
        <Dynamic />
      </Suspense>
    </main>
  )
}
