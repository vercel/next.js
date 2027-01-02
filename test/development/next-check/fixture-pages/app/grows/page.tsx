'use client'

import { useEffect, useState } from 'react'

function Banner() {
  const [text, setText] = useState('')
  useEffect(() => {
    const timer = setTimeout(() => setText('Back online'), 300)
    return () => clearTimeout(timer)
  }, [])
  return (
    <div id="banner" style={{ height: text ? 50 : 10 }}>
      {text}
    </div>
  )
}

// No boundary: the browser changes the page after it is shown.
export default function Page() {
  return (
    <main>
      <Banner />
      <h1>Status</h1>
    </main>
  )
}
