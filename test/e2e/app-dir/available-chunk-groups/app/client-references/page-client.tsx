'use client'

import { useEffect, useState } from 'react'
import { layoutShared } from '../../lib/layout-shared'
import { segmentLayoutShared } from '../../lib/segment-layout-shared'
import { refOwn } from '../../lib/ref-own'

export function PageClient() {
  const [hydrated, setHydrated] = useState(false)
  useEffect(() => setHydrated(true), [])

  return (
    <>
      <p id="page-values">
        {[layoutShared, segmentLayoutShared, refOwn].join(',')}
      </p>
      <p id="hydrated">{hydrated ? 'yes' : 'no'}</p>
    </>
  )
}
