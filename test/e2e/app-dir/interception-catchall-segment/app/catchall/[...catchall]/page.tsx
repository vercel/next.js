import { Suspense } from 'react'

type Params = Promise<{ catchall: string[] }>

async function Item({ params }: { params: Params }) {
  const { catchall } = await params
  return <p id="full-page">{JSON.stringify(catchall)}</p>
}

export default function CatchAllPage({ params }: { params: Params }) {
  return (
    <Suspense fallback={<p>Loading page...</p>}>
      <Item params={params} />
    </Suspense>
  )
}
