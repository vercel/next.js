import { Suspense } from 'react'
import { connection } from 'next/server'

async function BuildId() {
  await connection()
  return (
    <div id="build-id">
      Build ID:{' '}
      {process.env.NEXT_PUBLIC_BUILD_ID ?? process.env.NEXT_DEPLOYMENT_ID}
    </div>
  )
}

export default function TargetPage() {
  return (
    <Suspense fallback={<div>Loading...</div>}>
      <BuildId />
    </Suspense>
  )
}
