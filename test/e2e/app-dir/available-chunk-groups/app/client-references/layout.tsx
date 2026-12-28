import type { ReactNode } from 'react'
import { SegmentLayoutClient } from './segment-layout-client'

export default function Layout({ children }: { children: ReactNode }) {
  return (
    <>
      <SegmentLayoutClient />
      {children}
    </>
  )
}
