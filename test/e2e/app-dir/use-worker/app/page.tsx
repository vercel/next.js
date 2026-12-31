'use client'

import { Case } from '../components/case'
import { blockFor } from './workers/blocking'
import {
  fail,
  getCount,
  increment,
  roundTrip,
  whereAmI,
} from './workers/environment'
import multiply, { add, fibonacci, renamedSubtract } from './workers/math'

export default function Page() {
  return (
    <main>
      <Case id="where-am-i" run={() => whereAmI()} />
      <Case id="add" run={() => add(1, 2)} />
      <Case id="fibonacci" run={() => fibonacci(20)} />
      <Case id="renamed" run={() => renamedSubtract(5, 3)} />
      <Case id="default" run={() => multiply(6, 7)} />
      <Case
        id="concurrent"
        run={() => Promise.all([add(1, 2), multiply(2, 3), add(3, 4)])}
      />
      <Case id="increment" run={() => increment()} />
      <Case id="get-count" run={() => getCount()} />
      <Case
        id="round-trip"
        run={async () => {
          const value = await roundTrip(new Map([['epoch', new Date(0)]]))
          return {
            isMap: value instanceof Map,
            epoch: value.get('epoch'),
          }
        }}
      />
      <Case id="throw" run={() => fail('out of range')} />
      <Case
        id="uncloneable"
        // A function can't be sent to another thread.
        run={() => roundTrip(() => {})}
      />
      <Case
        id="blocking"
        run={async () => {
          // If the function blocked this thread, the interval would not fire
          // until it returned.
          let ticks = 0
          const interval = setInterval(() => ticks++, 10)
          try {
            await blockFor(500)
          } finally {
            clearInterval(interval)
          }
          return { stayedResponsive: ticks >= 5 }
        }}
      />
    </main>
  )
}
