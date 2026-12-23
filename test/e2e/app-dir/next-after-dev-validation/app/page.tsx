import { Suspense } from 'react'
import { after } from 'next/server'

// A failed cache fill forces a validation rerender on each request.
async function failToLoad() {
  'use cache'
  throw new Error('Failed to load')
}

async function Content() {
  try {
    await failToLoad()
    return null
  } catch {
    after(() => {
      console.log('[next-after-dev-validation] after callback ran')
    })
    return <p id="content">Fallback rendered.</p>
  }
}

export default function Page() {
  return (
    <Suspense fallback={<p>Loading...</p>}>
      <Content />
    </Suspense>
  )
}
