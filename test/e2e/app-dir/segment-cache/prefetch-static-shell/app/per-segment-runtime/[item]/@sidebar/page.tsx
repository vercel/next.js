import { connection } from 'next/server'
import { Suspense } from 'react'

// Only has a dynamic hole, which a runtime prefetch can't fill either.
export default function Sidebar() {
  return (
    <aside>
      <Suspense fallback="Waiting for navigation...">
        <Content />
      </Suspense>
    </aside>
  )
}

async function Content() {
  await connection()
  return 'Navigation content'
}
