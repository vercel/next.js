import { Suspense } from 'react'

async function User({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  return <p>user {id}</p>
}

export default function Page({ params }: { params: Promise<{ id: string }> }) {
  return (
    <Suspense fallback={<p>loading</p>}>
      <User params={params} />
    </Suspense>
  )
}
