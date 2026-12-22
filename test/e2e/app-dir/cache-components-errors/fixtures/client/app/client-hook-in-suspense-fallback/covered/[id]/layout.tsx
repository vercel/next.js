import { Suspense } from 'react'
import { DynamicContent } from '../../dynamic-content'
import { LoadingFallback } from '../../loading-fallback'

export default function Layout({ children }: { children: React.ReactNode }) {
  return (
    <>
      <Suspense fallback={<p>Loading</p>}>
        <Suspense fallback={<LoadingFallback />}>
          <DynamicContent />
        </Suspense>
      </Suspense>
      {children}
    </>
  )
}
