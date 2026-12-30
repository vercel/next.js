'use client'

import { captureOwnerStack } from 'react'

export function LogOwnerStack() {
  if (typeof window === 'undefined') {
    // During SSR, the owners of this Client Component are Server Components.
    // Their frames come from fake functions created by the SSR Flight client.
    const error = new Error('ssr-owner-stack')
    error.stack = 'Error: ssr-owner-stack' + captureOwnerStack()
    console.error(error)
  }
  return null
}
