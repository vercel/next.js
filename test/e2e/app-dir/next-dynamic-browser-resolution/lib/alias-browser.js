'use client'

import { useEffect, useState } from 'react'

export const IMPL_MARKER = 'DUAL_ALIAS_BROWSER_TARGET'

export default function DualAlias() {
  const [mounted, setMounted] = useState(false)
  useEffect(() => setMounted(true), [])
  return (
    <p id="dual-alias" data-impl={IMPL_MARKER} suppressHydrationWarning>
      {mounted ? IMPL_MARKER : ''}
    </p>
  )
}
