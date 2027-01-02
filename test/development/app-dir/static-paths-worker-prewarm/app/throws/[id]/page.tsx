import { Suspense } from 'react'

export function generateStaticParams(): Array<{ id: string }> {
  throw new Error('static-paths-worker-prewarm: generateStaticParams failed')
}

async function Id({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  return <h1 id="throws">Throws {id}</h1>
}

export default function Page({ params }: { params: Promise<{ id: string }> }) {
  return (
    <Suspense fallback={<p>loading</p>}>
      <Id params={params} />
    </Suspense>
  )
}
