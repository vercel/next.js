'use client'

import { lazy, Suspense, useState } from 'react'

const First = lazy(() => import('./first'))
const Second = lazy(() => import('./second'))

export default function Page() {
  const [show, setShow] = useState(false)
  return show ? (
    <Suspense fallback="Loading">
      <First />
      <Second />
    </Suspense>
  ) : (
    <button id="load-both" onClick={() => setShow(true)}>
      Load both
    </button>
  )
}
