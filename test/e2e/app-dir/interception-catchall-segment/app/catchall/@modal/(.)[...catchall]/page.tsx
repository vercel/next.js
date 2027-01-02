import { Suspense } from 'react'

type Params = Promise<{ catchall: string[] }>

async function Item({ params }: { params: Params }) {
  const { catchall } = await params
  return <p id="modal">{JSON.stringify(catchall)}</p>
}

export default function CatchAllModal({ params }: { params: Params }) {
  return (
    <Suspense fallback={<p>Loading modal...</p>}>
      <Item params={params} />
    </Suspense>
  )
}
