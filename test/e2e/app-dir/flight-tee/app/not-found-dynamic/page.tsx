import { Suspense } from 'react'
import { notFound } from 'next/navigation'
import { connection } from 'next/server'

async function TriggerNotFound() {
  await connection()
  notFound()
  return null
}

export default function NotFoundDynamicPage() {
  return (
    <Suspense fallback={<p>loading</p>}>
      <TriggerNotFound />
    </Suspense>
  )
}
