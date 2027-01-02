'use client'

import { useState } from 'react'

function format(value: unknown): string {
  return value instanceof Error
    ? `${value.name}: ${value.message}`
    : JSON.stringify(value)
}

/** Runs `run` on click and shows how the promise that it returns settled. */
export function Case({ id, run }: { id: string; run: () => Promise<unknown> }) {
  const [output, setOutput] = useState('idle')

  return (
    <div>
      <button
        id={id}
        onClick={async () => {
          setOutput('pending')
          try {
            setOutput(`resolved: ${format(await run())}`)
          } catch (error) {
            setOutput(`rejected: ${format(error)}`)
          }
        }}
      >
        {id}
      </button>
      <pre id={`${id}-output`}>{output}</pre>
    </div>
  )
}
