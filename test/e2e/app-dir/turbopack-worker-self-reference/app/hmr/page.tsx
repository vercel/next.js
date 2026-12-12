'use client'

import { useEffect, useState } from 'react'
import { hmrText } from './hmr-text'

export default function Page() {
  // Set once after mounting. It survives HMR updates, but not a full reload.
  const [marker, setMarker] = useState('')
  useEffect(() => {
    setMarker((current) => current || String(Math.random()))
  }, [])
  const [response, setResponse] = useState('idle')

  return (
    <>
      <p id="hmr-marker">{marker}</p>
      <p id="hmr-text">{hmrText}</p>
      <p id="hmr-response">{response}</p>
      <button
        id="hmr-spawn"
        onClick={() => {
          setResponse('waiting')
          const worker = new Worker(new URL('./hmr-worker.js', import.meta.url))
          worker.onmessage = (event: MessageEvent<string>) => {
            setResponse(event.data)
            worker.terminate()
          }
          worker.onerror = (event) => {
            setResponse(`error: ${event.message}`)
            worker.terminate()
          }
          worker.postMessage('ping')
        }}
      >
        Spawn
      </button>
    </>
  )
}
