'use client'

import { useState } from 'react'
import { value } from '../lib/forwarder'
import { namespace } from '../lib/namespace-lib'

export default function Page() {
  const [local, setLocal] = useState('')
  const [fresh, setFresh] = useState('')
  const [reexport, setReexport] = useState('')

  async function load() {
    const module = await import('../lib/self-accepted')
    setLocal(module.read())
    setFresh(module.read())
    setReexport(module.value)
  }

  async function loadSimple() {
    const module = await import('../lib/self-accepted-simple')
    setLocal(module.read())
    setFresh(module.read())
  }

  return (
    <main>
      <p id="forwarded">{value}</p>
      <p id="namespace">{namespace.member}</p>
      <button id="import-again" onClick={load}>
        Import again
      </button>
      <button id="import-simple" onClick={loadSimple}>
        Import without re-exports
      </button>
      <p id="local">{local}</p>
      <p id="fresh">{fresh}</p>
      <p id="reexport">{reexport}</p>
    </main>
  )
}
