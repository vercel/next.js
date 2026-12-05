'use client'

import { useState } from 'react'
import {
  setSameCookie,
  setUpdatedCookie,
  deleteMissingCookie,
  deleteExistingCookie,
} from './actions'

export function CookieActionButtons() {
  const [result, setResult] = useState('')

  return (
    <div>
      <p id="action-result">{result}</p>
      <button
        id="btn-set-same"
        onClick={async () => setResult(await setSameCookie())}
      >
        Set Same
      </button>
      <button
        id="btn-set-updated"
        onClick={async () => setResult(await setUpdatedCookie())}
      >
        Set Updated
      </button>
      <button
        id="btn-delete-missing"
        onClick={async () => setResult(await deleteMissingCookie())}
      >
        Delete Missing
      </button>
      <button
        id="btn-delete-existing"
        onClick={async () => setResult(await deleteExistingCookie())}
      >
        Delete Existing
      </button>
    </div>
  )
}
