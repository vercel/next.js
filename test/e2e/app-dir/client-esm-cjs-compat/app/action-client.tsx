'use client'

import { useState } from 'react'
import { pingAction } from './actions'

export function ActionClient() {
  const [result, setResult] = useState('idle')

  return (
    <div>
      <button
        id="server-action-btn"
        type="button"
        onClick={async () => {
          setResult(await pingAction('esm'))
        }}
      >
        Run Action
      </button>
      <span id="server-action-result">{result}</span>
    </div>
  )
}
