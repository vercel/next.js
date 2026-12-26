import { Suspense } from 'react'

type Params = Promise<{ slug?: string[] }>

async function Item({ params }: { params: Params }) {
  const { slug } = await params
  return <p id="modal">{JSON.stringify(slug ?? null)}</p>
}

export default function OptionalModal({ params }: { params: Params }) {
  return (
    <Suspense fallback={<p>Loading modal...</p>}>
      <Item params={params} />
    </Suspense>
  )
}
