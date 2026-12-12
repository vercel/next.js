import { Suspense } from 'react'
import { connection } from 'next/server'
import { LargeList } from '../large-list'

async function DynamicList() {
  await connection()
  return (
    <Suspense fallback={<p id="fallback">Loading…</p>}>
      <LargeList />
    </Suspense>
  )
}

export default function Page() {
  return (
    <Suspense fallback={<p id="outer-fallback">Loading…</p>}>
      <DynamicList />
    </Suspense>
  )
}
