'use client'

import { useState } from 'react'
import { Case } from '../../components/case'
import { title } from './main-only'
import { slowSquare } from './worker-only'

const OFFSET = 1000

function withOffset(value: number): number {
  return value + OFFSET
}

// A function at the top level of the module.
async function whereAmI(): Promise<'worker' | 'window'> {
  'use worker'
  return 'WorkerGlobalScope' in globalThis ? 'worker' : 'window'
}

async function loadedModules(): Promise<{
  workerOnly: boolean
  mainOnly: boolean
}> {
  'use worker'
  return {
    // Only functions that run in the worker use this module.
    workerOnly:
      slowSquare(2) === 4 && '__USE_WORKER_TEST_WORKER_ONLY' in globalThis,
    mainOnly: '__USE_WORKER_TEST_MAIN_ONLY' in globalThis,
  }
}

export default function Page() {
  const [rate, setRate] = useState(2)
  const label = 'total'

  // `rate` is a variable of the component. Its current value is sent along
  // with every call.
  async function convert(amount: number): Promise<number> {
    'use worker'
    return amount * rate
  }

  const describe = async (value: number, { unit = 'px' } = {}) => {
    'use worker'
    const thread = await whereAmI()
    return `${label}: ${withOffset(value)}${unit} in ${thread}`
  }

  const factorial = async function (n: number): Promise<number> {
    'use worker'
    return n <= 1 ? 1 : n * (await factorial(n - 1))
  }

  async function countdown(from: number): Promise<number[]> {
    'use worker'
    return from === 0 ? [0] : [from, ...(await countdown(from - 1))]
  }

  const fail = async (message: string): Promise<never> => {
    'use worker'
    throw new TypeError(`${label}: ${message}`)
  }

  return (
    <main>
      <h1>{title}</h1>
      <button id="set-rate" onClick={() => setRate(3)}>
        rate: {rate}
      </button>
      <Case id="inline-where-am-i" run={() => whereAmI()} />
      <Case id="inline-closure" run={() => convert(21)} />
      <Case id="inline-arrow" run={() => describe(5)} />
      <Case id="inline-arguments" run={() => describe(5, { unit: 'em' })} />
      <Case id="inline-function-expression" run={() => factorial(5)} />
      <Case id="inline-recursive" run={() => countdown(3)} />
      <Case id="inline-throw" run={() => fail('nope')} />
      <Case
        id="inline-modules"
        run={async () => ({
          worker: await loadedModules(),
          window: {
            workerOnly: '__USE_WORKER_TEST_WORKER_ONLY' in globalThis,
            mainOnly: '__USE_WORKER_TEST_MAIN_ONLY' in globalThis,
          },
        })}
      />
    </main>
  )
}
