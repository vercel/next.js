'use client'

import { useState } from 'react'

// Two workers load the same async chunk, which spawns a nested worker. The
// nested worker uses a module that only the second worker imports.
export default function Page() {
  const [response, setResponse] = useState('idle')

  function start(worker: Worker) {
    setResponse('waiting')
    worker.onmessage = (event: MessageEvent<string>) => {
      setResponse(event.data)
      worker.terminate()
    }
    worker.onerror = (event) => {
      setResponse(`error: ${event.message}`)
      worker.terminate()
    }
    worker.postMessage('ping')
  }

  return (
    <>
      <p id="partial-response">{response}</p>
      <button
        id="partial-w1"
        onClick={() =>
          start(
            new Worker(new URL('../../modules/partial-w1.js', import.meta.url))
          )
        }
      >
        Spawn W1
      </button>
      <button
        id="partial-w2"
        onClick={() =>
          start(
            new Worker(new URL('../../modules/partial-w2.js', import.meta.url))
          )
        }
      >
        Spawn W2
      </button>
    </>
  )
}
