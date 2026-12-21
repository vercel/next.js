'use client'

import { useEffect, useState } from 'react'

type ProbeWindow = Window & {
  __beforeRan?: boolean
  __beforeRanAtHydration?: boolean
}

export function Probe() {
  const [hydrated, setHydrated] = useState(false)
  useEffect(() => {
    const w = window as ProbeWindow
    // `appBootstrap` runs the `beforeInteractive` scripts before hydrating.
    w.__beforeRanAtHydration = !!w.__beforeRan
    setHydrated(true)
  }, [])
  return (
    <p id="probe" data-hydrated={String(hydrated)}>
      probe
    </p>
  )
}
