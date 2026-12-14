'use client'

import { useState } from 'react'
import { connectSharedCounter } from '../../modules/connect-shared-counter'

// Connects to the counter SharedWorker, then embeds a different route that
// connects to the same SharedWorker from another chunk group.
export default function Page() {
  const [count, setCount] = useState('idle')
  const [showFrame, setShowFrame] = useState(false)

  return (
    <>
      <p id="shared-a">{count}</p>
      <button
        id="connect-a"
        onClick={() => connectSharedCounter((data: string) => setCount(data))}
      >
        Connect
      </button>
      <button id="show-frame" onClick={() => setShowFrame(true)}>
        Show frame
      </button>
      {showFrame ? <iframe id="frame-b" src="/shared-b" /> : null}
    </>
  )
}
