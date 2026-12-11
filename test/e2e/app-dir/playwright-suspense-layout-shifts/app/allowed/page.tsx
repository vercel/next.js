import { Suspense } from 'react'
import { Rows } from '../rows'

export default function Page() {
  return (
    <main>
      <Suspense
        fallback={
          <div
            id="allowed-fallback"
            data-nextjs-allow-layout-shift="empty for most accounts"
            style={{ height: 300 }}
          />
        }
      >
        <Rows count={2} />
      </Suspense>
    </main>
  )
}
