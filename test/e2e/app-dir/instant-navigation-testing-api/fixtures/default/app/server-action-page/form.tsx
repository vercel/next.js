'use client'

import { useActionState, useEffect } from 'react'
import { useRouter } from 'next/navigation'
import { redirectAction, submitAction } from './actions'

export function ActionForm() {
  const router = useRouter()
  const [state, formAction] = useActionState(submitAction, { message: null })

  // Once the action returns its result, start a client navigation. Under an
  // instant() lock this navigation is held, while the action itself completes.
  useEffect(() => {
    if (state.message) {
      router.replace('/target-page')
    }
  }, [state.message, router])

  return (
    <>
      <form action={formAction}>
        <input type="hidden" name="name" value="instant" />
        <button type="submit" id="submit-action">
          Submit
        </button>
        {state.message ? (
          <div data-testid="action-result">{state.message}</div>
        ) : null}
      </form>
      {/* The action redirects on the server, so its response carries the
          destination page instead of a result. */}
      <form action={redirectAction}>
        <button type="submit" id="submit-redirect-action">
          Submit and redirect
        </button>
      </form>
    </>
  )
}
