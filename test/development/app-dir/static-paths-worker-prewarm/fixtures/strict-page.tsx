import { Suspense } from 'react'

export const dynamicParams = false

export function generateStaticParams() {
  return [{ id: 'a' }, { id: 'b' }]
}

async function Id({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  return <h1 id="strict">Strict {id}</h1>
}

export default function Page({ params }: { params: Promise<{ id: string }> }) {
  return (
    <Suspense fallback={<p>loading</p>}>
      <Id params={params} />
    </Suspense>
  )
}
