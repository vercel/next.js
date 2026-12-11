import type { Instant } from 'next'
import { headers } from 'next/headers'
import assert from 'node:assert'
import { Suspense } from 'react'

export const instant: Instant = {
  level: 'experimental-error',
  unstable_samples: [
    {
      headers: [
        ['x-test-header', 'testValue'],
        ['x-missing-header', null],
      ],
    },
  ],
}
export const prefetch = 'partial'

export default async function Page() {
  return (
    <main>
      <p>
        When validated in build, a &quot;use cache: private&quot; scope should
        receive the headers specified in the sample.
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

  assert.equal(headersStore.get('x-test-header'), 'testValue')
  assert.equal(headersStore.has('x-test-header'), true)
  assert.equal(headersStore.get('x-missing-header'), null)
  assert.equal(headersStore.has('x-missing-header'), false)

  return null
}
