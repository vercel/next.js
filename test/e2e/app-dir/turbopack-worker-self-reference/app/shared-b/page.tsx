'use client'

import { useState } from 'react'
import { connectSharedCounter } from '../../modules/connect-shared-counter'
import { sharedValue } from '../shared'

// A second creator in a different chunk group (this route also imports the
// module the shared worker uses).
export default function Page() {
  const [count, setCount] = useState('idle')

  return (
    <>
      <p id="shared-b-value">{sharedValue}</p>
      <p id="shared-b">{count}</p>
      <button
        id="connect-b"
        onClick={() => connectSharedCounter((data: string) => setCount(data))}
      >
        Connect
      </button>
    </>
  )
}
