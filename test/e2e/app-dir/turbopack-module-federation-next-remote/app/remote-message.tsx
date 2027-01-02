'use client'

import dynamic from 'next/dynamic'
import { useEffect, useState } from 'react'

const RemoteStyled = dynamic(
  // @ts-expect-error -- provided by Module Federation at runtime
  () => import('nextRemote/styled'),
  { ssr: false }
)

export function RemoteMessage() {
  const [message, setMessage] = useState('loading')
  const [localMessage, setLocalMessage] = useState('')

  useEffect(() => {
    // @ts-expect-error -- provided by Module Federation at runtime
    import('nextRemote/message').then((module) => setMessage(module.message))
  }, [])

  return (
    <>
      <p id="remote-message">{message}</p>
      <RemoteStyled />
      <button
        id="load-local"
        onClick={() =>
          import('./local-message').then((module) =>
            setLocalMessage(module.localMessage)
          )
        }
      >
        Load a local chunk
      </button>
      <p id="local-message">{localMessage}</p>
    </>
  )
}
