'use client'

import ClientRows from '../client-rows'

export function BrowserOnlyRows() {
  if (typeof window === 'undefined') {
    throw new Error('These rows only render in the browser.')
  }
  return <ClientRows />
}
