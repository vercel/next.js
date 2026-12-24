import React, { type JSX } from 'react'
import type { HtmlProps } from './html-context.shared-runtime'

export const HeadManagerContext: React.Context<{
  updateHead?: (state: JSX.Element[]) => void
  mountedInstances?: Set<unknown>
  updateScripts?: (state: HtmlProps['scriptLoader']) => void
  scripts?: any
  getIsSsr?: () => boolean

  // Used in app directory, to render script tags as server components.
  appDir?: boolean
  nonce?: string
}> = React.createContext({})

if (process.env.NODE_ENV !== 'production') {
  HeadManagerContext.displayName = 'HeadManagerContext'
}
