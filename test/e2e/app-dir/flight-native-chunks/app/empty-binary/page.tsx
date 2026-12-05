import { connection } from 'next/server'
import { Suspense } from 'react'
import { Client } from './client'

export default function Page() {
  return (
    <Suspense fallback={<p>Loading</p>}>
      <Content />
    </Suspense>
  )
}

async function Content() {
  await connection()
  return (
    <Client
      data={new Uint8Array(0)}
      list={Array.from({ length: 40 }, () => 'x'.repeat(40))}
    />
  )
}
