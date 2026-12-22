import { Suspense } from 'react'
import { connection } from 'next/server'
import { Probe } from './probe'

async function Streamed() {
  await connection()
  // Resolve after the shell has been flushed, so this is streamed in later.
  await new Promise((resolve) => setTimeout(resolve, 500))
  return <p id="streamed">streamed</p>
}

export default function Page() {
  return (
    <main>
      <Probe />
      <Suspense fallback={<p id="loading">loading</p>}>
        <Streamed />
      </Suspense>
    </main>
  )
}
