import { Suspense } from 'react'
import { Rows } from '../rows'

// Every element has the same class. Only `data-testid` tells them apart.
export default function Page() {
  return (
    <main>
      <div className="box" data-testid="sidebar">
        <Suspense
          fallback={
            <div
              className="box"
              data-testid="spinner"
              style={{ height: 200 }}
            />
          }
        >
          <Rows count={1} />
        </Suspense>
        <div className="box" data-testid="links" style={{ height: 40 }}>
          Links
        </div>
      </div>
    </main>
  )
}
