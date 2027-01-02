'use client'

import { useRouter } from 'next/navigation'

export function PushControls() {
  const router = useRouter()

  return (
    <>
      <button id="push-slow" type="button" onClick={() => router.push('/slow')}>
        Push Slow
      </button>
      <button
        id="replace-slow"
        type="button"
        onClick={() => router.replace('/slow')}
      >
        Replace Slow
      </button>
    </>
  )
}
