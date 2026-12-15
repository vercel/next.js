'use client'

import Link from 'next/link'
import { useState } from 'react'

// Keep the link hidden until the test is listening for its prefetch.
export default function LinkAccordion() {
  const [visible, setVisible] = useState(false)
  return (
    <>
      <input
        type="checkbox"
        id="show-link"
        checked={visible}
        onChange={() => setVisible(!visible)}
      />
      {visible && (
        <Link href="/0?timeout=0" prefetch={true}>
          To Random Number
        </Link>
      )}
    </>
  )
}
