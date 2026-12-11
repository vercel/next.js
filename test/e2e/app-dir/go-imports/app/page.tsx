import { Suspense } from 'react'
import { Describe, Greet, Rendezvous } from '../greet/greet.go'

let nextRendezvousId = 0

async function Results() {
  // Start two Rendezvous calls concurrently before awaiting either. Each call
  // blocks in Go until its peer arrives, so both can only settle if the first
  // call returns a Promise without blocking the JS thread and both goroutines
  // execute in parallel.
  const key = `req-${++nextRendezvousId}`
  const p1 = Rendezvous(key, 'first')
  const p2 = Rendezvous(key, 'second')
  const [fromFirst, fromSecond] = await Promise.all([p1, p2])

  return (
    <>
      <p id="greeting">{await Greet('Andrew')}</p>
      <p id="person">{JSON.stringify(await Describe('Andrew'))}</p>
      <p id="rendezvous">{`${fromFirst},${fromSecond}`}</p>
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
