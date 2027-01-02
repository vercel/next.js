'use client'

import { useState } from 'react'
import { walk, type Entry } from '../lib/cycles'

const entries: Entry[] = ['p', 'q', 'r', 's', 't']

export function ClientCycles() {
  const [results, setResults] = useState<Partial<Record<Entry, string>>>({})
  return (
    <div>
      {entries.map((entry) => (
        <div key={entry}>
          <button
            id={`walk-${entry}`}
            onClick={() => {
              walk(entry).then(
                (result) =>
                  setResults((results) => ({ ...results, [entry]: result })),
                (error) =>
                  setResults((results) => ({
                    ...results,
                    [entry]: `error: ${error}`,
                  }))
              )
            }}
          >
            {entry}
          </button>
          <p id={`result-${entry}`}>{results[entry] ?? ''}</p>
        </div>
      ))}
    </div>
  )
}
