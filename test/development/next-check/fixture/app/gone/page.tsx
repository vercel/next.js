import { cookies } from 'next/headers'
import { notFound } from 'next/navigation'
import { Suspense } from 'react'

async function Order() {
  await cookies()
  notFound()
  return null
}

// The shell is sent before the page knows that there is nothing to show.
export default function Page() {
  return (
    <main>
      <h1>Order</h1>
      <Suspense fallback={<p>Loading the order…</p>}>
        <Order />
      </Suspense>
    </main>
  )
}
