import { Suspense } from 'react'
import { after } from 'next/server'

async function readUpstream() {
  'use cache: remote'

  const response = await fetch(
    `http://localhost:${process.env.PORT}/upstream`,
    { cache: 'no-store' }
  )
  if (!response.ok) {
    throw new Error(`Upstream returned ${response.status}`)
  }
  return response.text()
}

async function Content() {
  let result: string
  try {
    result = await readUpstream()
  } catch {
    // Neither the component nor the callback reads the clock.
    after(() => {
      console.log('[after-prerender-clock] after callback ran')
    })
    result = 'Upstream failed; fallback rendered.'
  }
  return <p id="result">{result}</p>
}

export default function Page() {
  return (
    <Suspense fallback={<p>Loading...</p>}>
      <Content />
    </Suspense>
  )
}
