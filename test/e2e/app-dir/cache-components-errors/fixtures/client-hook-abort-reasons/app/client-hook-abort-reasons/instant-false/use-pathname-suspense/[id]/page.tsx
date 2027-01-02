import { Suspense } from 'react'
import { UsePathname } from '../../../client'

export const instant = false

export default function Page() {
  return (
    <Suspense fallback={<p>loading pathname</p>}>
      <UsePathname />
    </Suspense>
  )
}
