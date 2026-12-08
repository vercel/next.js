import { Suspense } from 'react'
import { Describe, Greet, Sleep } from '../greet/greet.go'

async function Results() {
  // Start two 120ms Go sleeps concurrently. Calling Sleep must return a Promise
  // immediately without blocking the JS thread, and both goroutines must run in
  // parallel so total wall time stays well below 240ms.
  const t0 = performance.now()
  const p1 = Sleep(120)
  const p2 = Sleep(120)
  const syncElapsed = Math.round(performance.now() - t0)
  await Promise.all([p1, p2])
  const totalElapsed = Math.round(performance.now() - t0)

  return (
    <>
      <p id="greeting">{await Greet('Andrew')}</p>
      <p id="person">{JSON.stringify(await Describe('Andrew'))}</p>
      <p id="sync-elapsed">{syncElapsed}</p>
      <p id="total-elapsed">{totalElapsed}</p>
    </>
  )
}

export default function Page() {
  return (
    <Suspense fallback={<p>Loading</p>}>
      <Results />
    </Suspense>
  )
}
