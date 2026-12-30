import type { Metadata, ResolvingMetadata } from 'next'
import { connection } from 'next/server'
import { Suspense } from 'react'

export async function generateMetadata(
  _props: unknown,
  parent: ResolvingMetadata
): Promise<Metadata> {
  await parent
  // Runtime callers may return null from generateMetadata.
  return null as unknown as Metadata
}

async function DynamicBody() {
  await connection()
  return <p id="null-return">null return</p>
}

export default function NullReturnPage() {
  return (
    <Suspense fallback={<p>loading</p>}>
      <DynamicBody />
    </Suspense>
  )
}
