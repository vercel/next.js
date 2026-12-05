'use client'

import { useState } from 'react'

export function Client({
  data,
  list,
}: {
  data: Uint8Array
  list: string[]
}) {
  const [clicks, setClicks] = useState(0)
  return (
    <main>
      <p id="empty-binary-result">
        {data.byteLength} bytes, {list.length} entries
      </p>
      <button onClick={() => setClicks(clicks + 1)}>{clicks}</button>
    </main>
  )
}
