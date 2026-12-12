import { cookies } from 'next/headers'
import { Suspense } from 'react'
import { ensureThrows } from '../../../../ensure-error'

export const instant = {
  level: 'experimental-error',
  unstable_samples: [{ cookies: [] }],
}
export const prefetch = 'partial'

export default async function Page() {
  return (
    <main>
      <p>
        This page reads a cookie inside &quot;use cache: private&quot; that is
        not declared in the sample, so it should fail validation with an
        exhaustiveness error.
      </p>
      <Suspense fallback={<div>Loading...</div>}>
        <PrivateCachedCookies />
      </Suspense>
    </main>
  )
}

async function PrivateCachedCookies() {
  'use cache: private'
  const cookieStore = await cookies()

  ensureThrows(
    () => cookieStore.get('undeclaredCookie'),
    `Expected get() to throw for undeclared cookies`
  )
  return null
}
