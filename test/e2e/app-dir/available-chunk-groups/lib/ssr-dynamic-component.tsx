import { useEffect, useState } from 'react'
import { layoutShared } from './layout-shared'
import { ssrShared } from './ssr-shared'

// Tracked: loaded with `next/dynamic` and rendered during SSR.
export const ssrDynamicComponent = 'acg:ssr-dynamic-component'

export default function SsrDynamicComponent() {
  // Set by this component itself, so it shows that the dynamically loaded
  // component hydrated, not only its parent.
  const [hydrated, setHydrated] = useState(false)
  useEffect(() => setHydrated(true), [])

  return (
    <>
      <p id="ssr-dynamic-values">
        {[layoutShared, ssrShared, ssrDynamicComponent].join(',')}
      </p>
      <p id="ssr-dynamic-hydrated">{hydrated ? 'yes' : 'no'}</p>
    </>
  )
}
