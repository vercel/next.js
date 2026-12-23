'use client'

import Link from 'next/link'
import { useState } from 'react'

export default function OtherPage() {
  const [text, setText] = useState('')
  return (
    <main>
      <p id="other">other</p>
      <input value={text} onChange={(event) => setText(event.target.value)} />
      <Link href="/third" id="to-third">
        Third
      </Link>
      <Link href="/">Home</Link>
    </main>
  )
}
