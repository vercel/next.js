'use client'

import Link from 'next/link'
import { useState } from 'react'

function LinkAccordion() {
  const [visible, setVisible] = useState(false)
  return (
    <>
      <button id="toggle-home" onClick={() => setVisible(!visible)}>
        Toggle home link
      </button>
      {visible && (
        <Link href="/" prefetch={true}>
          Home
        </Link>
      )}
    </>
  )
}

export default function Page() {
  return (
    <>
      <h2>Target Page</h2>
      <LinkAccordion />
    </>
  )
}
