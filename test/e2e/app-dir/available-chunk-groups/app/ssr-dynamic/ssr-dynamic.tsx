'use client'

import dynamic from 'next/dynamic'
import { ssrShared } from '../../lib/ssr-shared'

// Rendered during SSR, and loaded as a separate chunk group on the client.
const SsrDynamicComponent = dynamic(
  () => import('../../lib/ssr-dynamic-component')
)

export function SsrDynamic() {
  return (
    <>
      <p id="page-values">{ssrShared}</p>
      <SsrDynamicComponent />
    </>
  )
}
