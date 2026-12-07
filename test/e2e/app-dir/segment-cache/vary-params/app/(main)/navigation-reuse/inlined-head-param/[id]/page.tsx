import { connection } from 'next/server'
import { Suspense } from 'react'

type Params = { id: string }

export function generateStaticParams() {
  return [{ id: 'a' }, { id: 'b' }]
}

export async function generateMetadata({
  params,
}: {
  params: Promise<Params>
}) {
  const { id } = await params
  return { title: `Inlined head param: ${id}` }
}

async function Content() {
  await connection()
  return 'Inlined head navigation content'
}

// Never reads params. The dynamic hole lets an id that wasn't prerendered
// render its metadata at request time.
export default function Page() {
  return (
    <>
      <p id="kept-page">Kept page with an inlined head</p>
      <Suspense fallback="Waiting for the navigation...">
        <Content />
      </Suspense>
    </>
  )
}
