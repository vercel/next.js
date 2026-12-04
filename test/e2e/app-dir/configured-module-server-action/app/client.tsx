'use client'

import { useState } from 'react'
import { typedAction } from './actions.customts'
import { plainAction } from './actions.customjs'

export default function Client() {
  const [result, setResult] = useState('not clicked')
  return (
    <section>
      <button id="run-ts" onClick={async () => setResult(await typedAction(1))}>
        ts
      </button>
      <button id="run-js" onClick={async () => setResult(await plainAction(1))}>
        js
      </button>
      <p id="result">{result}</p>
    </section>
  )
}
