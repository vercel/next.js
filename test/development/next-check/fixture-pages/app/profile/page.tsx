import { cookies } from 'next/headers'
import { Suspense } from 'react'

async function Name() {
  const session = (await cookies()).get('session')
  return <p>{session ? `Signed in as ${session.value}` : 'Signed out'}</p>
}

export default function Page() {
  return (
    <main>
      <h1>Profile</h1>
      <Suspense fallback={<p>Loading profile</p>}>
        <Name />
      </Suspense>
    </main>
  )
}
