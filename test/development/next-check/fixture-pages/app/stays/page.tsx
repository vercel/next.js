'use client'

import Link from 'next/link'

// A click on the link does something else.
export default function Page() {
  return (
    <main>
      <h1>Unsaved changes</h1>
      <Link href="/steady" onClick={(event) => event.preventDefault()}>
        Steady
      </Link>
    </main>
  )
}
