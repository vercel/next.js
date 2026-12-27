import { cookies } from 'next/headers'
import { Suspense } from 'react'

async function Name() {
  return (
    <p id="name" style={{ height: 60 }}>
      Signed in as {(await cookies()).get('session')?.value}
    </p>
  )
}

export default function Page() {
  return (
    <main>
      <h1>Account</h1>
      <Suspense fallback={<p style={{ height: 20 }}>Loading account</p>}>
        <Name />
      </Suspense>
      <button id="save">Save</button>
    </main>
  )
}
