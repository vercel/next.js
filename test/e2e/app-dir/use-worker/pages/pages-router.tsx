import { Case } from '../components/case'
import { whereAmI } from '../app/workers/environment'
import { add } from '../app/workers/math'

export default function Page() {
  const base = 40

  async function inline(value: number) {
    'use worker'
    return {
      thread: 'WorkerGlobalScope' in globalThis ? 'worker' : 'window',
      value: base + value,
    }
  }

  return (
    <main>
      <Case id="where-am-i" run={() => whereAmI()} />
      <Case id="add" run={() => add(1, 2)} />
      <Case id="inline" run={() => inline(2)} />
    </main>
  )
}
