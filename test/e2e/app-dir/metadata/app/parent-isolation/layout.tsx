import type { Metadata } from 'next'
import type { ReactNode } from 'react'

export const metadata: Metadata = {
  keywords: ['root-keyword'],
  openGraph: {
    title: 'Parent OG Title',
    description: 'Parent OG Description',
    images: 'https://example.com/parent-og.png',
  },
}

export default function ParentIsolationLayout({
  children,
}: {
  children: ReactNode
}) {
  return <>{children}</>
}
