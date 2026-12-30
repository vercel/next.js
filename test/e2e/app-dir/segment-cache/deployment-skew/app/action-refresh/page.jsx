import { Suspense } from 'react'
import { refresh } from 'next/cache'
import { connection } from 'next/server'

async function refreshAction() {
  'use server'
  refresh()
}

async function BuildId() {
  await connection()
  return (
    <div id="action-refresh-build-id">
      Build ID:{' '}
      {process.env.NEXT_PUBLIC_BUILD_ID ?? process.env.NEXT_DEPLOYMENT_ID}
    </div>
  )
}

export default function ActionRefreshPage() {
  return (
    <div>
      <h1 id="action-refresh-page">Action Refresh Page</h1>
      <Suspense fallback={<div>Loading...</div>}>
        <BuildId />
      </Suspense>
      <form action={refreshAction}>
        <button id="refresh-action-button" type="submit">
          Refresh via Server Action
        </button>
      </form>
    </div>
  )
}
