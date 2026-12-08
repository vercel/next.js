import { Suspense } from 'react'
import { Greet } from '../../greet/greet.go'

async function Cached() {
  'use cache'
  return <p id="cached">{await Greet('cached')}</p>
}

async function Uncached() {
  return <p id="uncached">{await Greet('uncached')}</p>
}

export default function Page() {
  return (
    <>
      <Cached />
      <Suspense fallback={<p id="fallback">Loading</p>}>
        <Uncached />
      </Suspense>
    </>
  )
}
