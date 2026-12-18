import { Suspense } from 'react'

async function Id({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  return <h1 id="plain">Plain {id}</h1>
}

export default function Page({ params }: { params: Promise<{ id: string }> }) {
  return (
    <Suspense fallback={<p>loading</p>}>
      <Id params={params} />
    </Suspense>
  )
}
