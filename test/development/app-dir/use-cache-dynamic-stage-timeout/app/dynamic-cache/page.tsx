import { Suspense } from 'react'
import { getShortStaleValue } from './cache'

async function getSlowValue() {
  'use cache'
  // This fill takes longer than the configured one-second prerender timeout.
  await new Promise<void>((resolve) => setTimeout(resolve, 2_000))
  return 'slow value'
}

async function Content() {
  const first = await getShortStaleValue()
  const second = await getSlowValue()
  return (
    <p id="cached">
      {first}: {second}
    </p>
  )
}

export default function Page() {
  return (
    <Suspense fallback="Loading...">
      <Content />
    </Suspense>
  )
}
