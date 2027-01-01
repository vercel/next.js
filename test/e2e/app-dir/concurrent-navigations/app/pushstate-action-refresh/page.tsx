import { Suspense } from 'react'
import { Client } from './client'

async function Slow({
  searchParams,
}: {
  searchParams: Promise<Record<string, string>>
}) {
  await searchParams
  await new Promise((r) => setTimeout(r, 1000))
  return <p id="slow-content">slow resolved</p>
}

export default function Page({
  searchParams,
}: {
  searchParams: Promise<Record<string, string>>
}) {
  return (
    <main>
      <Client />
      <Suspense fallback={<p id="slow-fallback">loading...</p>}>
        <Slow searchParams={searchParams} />
      </Suspense>
    </main>
  )
}
