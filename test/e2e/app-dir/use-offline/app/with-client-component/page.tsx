import { Suspense } from 'react'
import { connection } from 'next/server'
import { ClientContent } from './client-content'

async function DynamicContent() {
  await connection()
  return <ClientContent />
}

export default function WithClientComponentPage() {
  return (
    <div id="with-client-component-content">
      <h1>Page with a client component</h1>
      <Suspense
        fallback={<div id="with-client-component-loading">Loading...</div>}
      >
        <DynamicContent />
      </Suspense>
    </div>
  )
}
