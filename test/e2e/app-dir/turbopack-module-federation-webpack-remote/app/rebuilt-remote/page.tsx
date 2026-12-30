'use client'

import { useEffect, useState } from 'react'

export default function RebuiltRemotePage() {
  const [message, setMessage] = useState('loading')

  useEffect(() => {
    // @ts-expect-error -- provided by Module Federation at runtime
    import('catalog/message').then(
      (remote) => setMessage(remote.message),
      (error: Error) => setMessage(`error: ${error.message}`)
    )
  }, [])

  return <p id="remote-message">{message}</p>
}
