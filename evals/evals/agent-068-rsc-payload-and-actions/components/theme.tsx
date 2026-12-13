'use client'

import { createContext, useContext } from 'react'

const ThemeContext = createContext<string | null>(null)

export function ThemeProvider({
  theme,
  children,
}: {
  theme: string
  children: React.ReactNode
}) {
  return <ThemeContext.Provider value={theme}>{children}</ThemeContext.Provider>
}

export function useTheme() {
  const value = useContext(ThemeContext)
  if (!value) {
    throw new Error('useTheme must be used within ThemeProvider')
  }
  return value
}

export function ThemeBadge() {
  const theme = useTheme()
  return <span>Theme: {theme}</span>
}
