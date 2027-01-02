import { whereAmI } from '../workers/environment'
import { add } from '../workers/math'

async function inlineWhereAmI(): Promise<'worker' | 'server'> {
  'use worker'
  return 'WorkerGlobalScope' in globalThis ? 'worker' : 'server'
}

// On the server there are no Web Workers. The functions run in place.
export default async function Page() {
  const factor = 7

  const multiply = async (value: number) => {
    'use worker'
    return value * factor
  }

  return (
    <main>
      <p id="where-am-i">{await whereAmI()}</p>
      <p id="add">{await add(1, 2)}</p>
      <p id="inline-where-am-i">{await inlineWhereAmI()}</p>
      <p id="inline-closure">{await multiply(6)}</p>
    </main>
  )
}
