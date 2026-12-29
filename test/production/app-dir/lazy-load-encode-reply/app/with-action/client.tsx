'use client'

import { useState } from 'react'
import { greet, invokeBound } from './actions'

export function ClientActions({
  boundEcho,
}: {
  boundEcho: () => Promise<string>
}) {
  const [result, setResult] = useState('')
  const [boundResult, setBoundResult] = useState('')

  return (
    <div>
      <button
        id="run-action"
        onClick={async () => {
          setResult(await greet('world'))
        }}
      >
        Run Action
      </button>
      <p id="result">{result}</p>
      <button
        id="run-bound-action"
        onClick={async () => {
          setBoundResult(await invokeBound(boundEcho))
        }}
      >
        Run Bound Action
      </button>
      <p id="bound-result">{boundResult}</p>
    </div>
  )
}
