import { headers } from 'next/headers'
import { Suspense } from 'react'
import { ensureThrows } from '../../../../ensure-error'

export const instant = {
  level: 'experimental-error',
  unstable_samples: [{ headers: [] }],
}
export const prefetch = 'partial'

export default async function Page() {
  return (
    <main>
      <p>
        This page reads a header inside &quot;use cache: private&quot; that is
        not declared in the sample, so it should fail validation with an
        exhaustiveness error.
      </p>
      <Suspense fallback={<div>Loading...</div>}>
        <PrivateCachedHeaders />
      </Suspense>
    </main>
  )
}

async function PrivateCachedHeaders() {
  'use cache: private'
  const headersStore = await headers()

  ensureThrows(
    () => headersStore.get('undeclaredHeader'),
    `Expected get() to throw for undeclared headers`
  )
  return null
}
