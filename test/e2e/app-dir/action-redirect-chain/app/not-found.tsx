import { Suspense } from 'react'
import { ClientUrl } from './dashboard/client-url'

export default function NotFound() {
  return (
    <Suspense fallback={null}>
      <p id="server">Not found</p>
      <ClientUrl />
    </Suspense>
  )
}
