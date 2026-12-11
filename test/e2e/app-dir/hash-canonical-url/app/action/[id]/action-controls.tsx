'use client'

import { useState } from 'react'
import { usePathname } from 'next/navigation'
import { redirectWithHash, revalidate } from '../actions'

export function ActionControls() {
  const pathname = usePathname()
  const [revalidated, setRevalidated] = useState(false)

  return (
    <>
      <button
        id="run-revalidate"
        onClick={async () => {
          await revalidate(pathname)
          setRevalidated(true)
        }}
      >
        revalidate
      </button>
      {revalidated && <p id="revalidated">revalidated</p>}
      <button id="run-redirect-with-hash" onClick={() => redirectWithHash()}>
        redirect with hash
      </button>
    </>
  )
}
