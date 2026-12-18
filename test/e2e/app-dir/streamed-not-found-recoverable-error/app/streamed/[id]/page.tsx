import { notFound } from 'next/navigation'
import { Suspense } from 'react'

export function generateStaticParams() {
  return [{ id: 'known' }]
}

type Props = {
  params: Promise<{ id: string }>
}

async function Item({ params }: Props) {
  const { id } = await params
  if (id !== 'known') notFound()
  return <h1>Item {id}</h1>
}

export default function Page({ params }: Props) {
  return (
    <Suspense fallback={<p>Loading</p>}>
      <Item params={params} />
    </Suspense>
  )
}
