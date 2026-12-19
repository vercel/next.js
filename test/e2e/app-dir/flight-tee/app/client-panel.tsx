'use client'

import { Suspense, use, useState, type ReactNode } from 'react'

function DeferredValue({ promise }: { promise: Promise<string> }) {
  const value = use(promise)
  return <span id="deferred">{value}</span>
}

export function ClientPanel({
  nested,
  createdAt,
  entries,
  tags,
  bytes,
  longText,
  deferred,
  serverChild,
  onAction,
}: {
  nested: { count: number; items: string[]; optional?: undefined }
  createdAt: Date
  entries: Map<string, number>
  tags: Set<string>
  bytes: Uint8Array
  longText: string
  deferred: Promise<string>
  serverChild: ReactNode
  onAction: (input: string) => Promise<string>
}) {
  const [clicks, setClicks] = useState(0)
  const [actionResult, setActionResult] = useState('idle')

  return (
    <div>
      <p id="nested">
        {nested.count}:{nested.items.join(',')}:{String('optional' in nested)}
      </p>
      <p id="date">{createdAt.toISOString()}</p>
      <p id="map">
        {Array.from(entries.entries())
          .map(([k, v]) => `${k}=${v}`)
          .join(',')}
      </p>
      <p id="set">{Array.from(tags).join(',')}</p>
      <p id="bytes">{Array.from(bytes).join(',')}</p>
      <p id="long-text-len">{longText.length}</p>
      <p id="long-text-head">{longText.slice(0, 32)}</p>
      <Suspense fallback={<span id="deferred-loading">waiting</span>}>
        <DeferredValue promise={deferred} />
      </Suspense>
      <div id="server-child">{serverChild}</div>
      <button id="counter" onClick={() => setClicks((c) => c + 1)}>
        clicks:{clicks}
      </button>
      <button
        id="run-action"
        onClick={async () => {
          const res = await onAction('hello')
          setActionResult(res)
        }}
      >
        action:{actionResult}
      </button>
    </div>
  )
}
