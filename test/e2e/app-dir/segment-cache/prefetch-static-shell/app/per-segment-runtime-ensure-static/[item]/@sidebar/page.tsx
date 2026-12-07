import { connection } from 'next/server'
import { Suspense } from 'react'

// Only has a dynamic hole, which a runtime request can't fill either.
export default function Sidebar() {
  return (
    <aside>
      <Suspense fallback="Waiting for the clamped navigation...">
        <Content />
      </Suspense>
    </aside>
  )
}

async function Content() {
  await connection()
  return 'Clamped navigation content'
}
