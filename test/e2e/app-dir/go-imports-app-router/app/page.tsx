import { Suspense } from 'react'
import { Describe, Greet, Sleep } from '../greet/greet.go'

async function Results() {
  // The timer is due before Sleep starts, so it fires first only if Sleep leaves the
  // JS thread free while it runs.
  const order: string[] = []
  const timer = new Promise((resolve) => setTimeout(resolve, 0)).then(() => {
    order.push('timer')
  })
  await Promise.all([
    Sleep(100).then(() => {
      order.push('Sleep')
    }),
    timer,
  ])
  return (
    <>
      <p id="greeting">{await Greet('Andrew')}</p>
      <p id="person">{JSON.stringify(await Describe('Andrew'))}</p>
      <p id="order">{order.join(', ')}</p>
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
