'use client'

import { createContext, type ReactNode } from 'react'

const MarketContext = createContext<string | null>(null)

export function MarketProvider({
  market,
  children,
}: {
  market: string
  children: ReactNode
}) {
  return (
    <MarketContext.Provider value={market}>{children}</MarketContext.Provider>
  )
}
