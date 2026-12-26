'use client'

import { useState, useTransition } from 'react'
import { updateSettingAction } from './actions'

export function SettingsClient() {
  const [status, setStatus] = useState('idle')
  const [isPending, startTransition] = useTransition()

  return (
    <div>
      <button
        id="revalidate-btn"
        type="button"
        disabled={isPending}
        onClick={() => {
          startTransition(async () => {
            const res = await updateSettingAction()
            setStatus(`updated:${res.at}`)
          })
        }}
      >
        Update setting (revalidates)
      </button>
      <p id="status">{status}</p>
    </div>
  )
}
