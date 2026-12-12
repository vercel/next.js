'use client'

import { useEffect, useId, useState } from 'react'

export function Counter() {
  // The server renders the Turbopack runtime `<script>` next to the app tree.
  // Production hydration doesn't patch or report a mismatched attribute, so
  // the server's id (`data-server-id`, kept from the HTML) is compared with the
  // id the client computed (`data-client-id`, set after hydration).
  const id = useId()
  const [count, setCount] = useState(0)
  const [clientId, setClientId] = useState<string | null>(null)
  useEffect(() => setClientId(id), [id])

  return (
    <button
      id="counter"
      data-server-id={id}
      data-client-id={clientId ?? undefined}
      data-hydrated={clientId !== null ? 'true' : 'false'}
      onClick={() => setCount((c) => c + 1)}
    >
      {count}
    </button>
  )
}
