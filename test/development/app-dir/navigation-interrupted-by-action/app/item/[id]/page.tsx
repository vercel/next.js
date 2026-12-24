import { Suspense } from 'react'

async function Item({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  return <h1 id={`item-${id}`}>{`Item number ${id}`}</h1>
}

export default function Page({ params }: { params: Promise<{ id: string }> }) {
  return (
    <Suspense fallback={<p>Loading...</p>}>
      <Item params={params} />
    </Suspense>
  )
}
