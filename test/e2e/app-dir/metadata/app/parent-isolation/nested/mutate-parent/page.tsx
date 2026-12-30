import type { Metadata, ResolvingMetadata } from 'next'
import { connection } from 'next/server'
import { Suspense } from 'react'

export async function generateMetadata(
  _props: unknown,
  parent: ResolvingMetadata
): Promise<Metadata> {
  const resolvedParent = await parent
  if (
    Array.isArray(resolvedParent.keywords) &&
    !Object.isFrozen(resolvedParent.keywords)
  ) {
    resolvedParent.keywords.push('mutated')
  }
  return {
    description: 'parent-mutation-check',
  }
}

async function DynamicBody() {
  await connection()
  return <p id="mutate-parent">mutate parent</p>
}

export default function MutateParentPage() {
  return (
    <Suspense fallback={<p>loading</p>}>
      <DynamicBody />
    </Suspense>
  )
}
