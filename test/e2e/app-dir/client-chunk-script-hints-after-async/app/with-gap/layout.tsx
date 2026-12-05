import type { ReactNode } from 'react'
import { headers } from 'next/headers'
import { LayoutClient } from './layout-client'

export default async function Layout({ children }: { children: ReactNode }) {
  const requestHeaders = await headers()

  // The test asks for a macrotask between the start of the render and the
  // point where this layout renders its client component. It stands in for
  // any real wait, such as a fetch or a database read.
  const gap = requestHeaders.get('x-test-gap')
  if (gap === 'immediate') {
    await new Promise((resolve) => setImmediate(resolve))
  } else if (gap === 'timeout') {
    await new Promise((resolve) => setTimeout(resolve, 50))
  }

  return (
    <section>
      <LayoutClient />
      {children}
    </section>
  )
}
