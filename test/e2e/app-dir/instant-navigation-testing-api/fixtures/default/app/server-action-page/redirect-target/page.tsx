import { Suspense } from 'react'
import { cookies } from 'next/headers'

export default function RedirectTargetPage() {
  return (
    <div>
      <h1 data-testid="redirect-target-title">Redirect Target</h1>
      <Suspense
        fallback={
          <div data-testid="redirect-target-fallback">
            Loading redirect target...
          </div>
        }
      >
        <RedirectTargetContent />
      </Suspense>
    </div>
  )
}

// Reports whether the request that rendered this content carried the instant
// testing cookie. A Server Action that redirects here fetches this page on the
// server and forwards the action request's cookies to that fetch.
async function RedirectTargetContent() {
  const cookieStore = await cookies()
  const instantCookie = cookieStore.has('next-instant-navigation-testing')
    ? 'forwarded'
    : 'absent'

  return (
    <div data-testid="redirect-target-content">
      {`Redirect target content (instant cookie: ${instantCookie})`}
    </div>
  )
}
