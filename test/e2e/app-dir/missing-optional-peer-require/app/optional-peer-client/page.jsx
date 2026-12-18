'use client'

import { useState } from 'react'
import fixture from 'optional-peer-fixture'

export default function Page() {
  const [result, setResult] = useState(null)

  function loadPeers() {
    const installed = fixture.loadInstalled()
    try {
      fixture.loadMissing()
      setResult({ installed, unexpectedSuccess: true })
    } catch (error) {
      setResult({ installed, code: error.code, message: error.message })
    }
  }

  return (
    <>
      <button onClick={loadPeers}>Load peers</button>
      {result && <pre id="result">{JSON.stringify(result)}</pre>}
    </>
  )
}
