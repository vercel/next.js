'use client'

import { type ReactNode, useState } from 'react'

export function CallAction({
  id,
  action,
}: {
  id: string
  action: () => Promise<ReactNode>
}) {
  const [result, setResult] = useState<ReactNode>(null)
  return (
    <div>
      <button
        id={id}
        onClick={async () => {
          try {
            setResult(await action())
          } catch (error) {
            setResult(`error: ${error}`)
          }
        }}
      >
        call
      </button>
      <div id={`${id}-result`}>{result}</div>
    </div>
  )
}
