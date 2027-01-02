import { Suspense } from 'react'
import { List } from './list'

export default function Page() {
  return (
    <Suspense fallback={<p>Loading</p>}>
      <List />
    </Suspense>
  )
}
