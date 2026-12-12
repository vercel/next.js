import { connection } from 'next/server'
import { Refresh } from './refresh'

// Slow enough that a document navigation can start while a refresh is pending.
export default async function Page() {
  await connection()
  await new Promise((resolve) => setTimeout(resolve, 1500))
  return (
    <main>
      <p id="rendered-at">{Date.now()}</p>
      <Refresh />
    </main>
  )
}
