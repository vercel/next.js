import { Suspense } from 'react'

async function FeaturedId({ params }: { params: Promise<{ id: string }> }) {
  return <p id="featured">{(await params).id}</p>
}

export default function FeaturedItem({
  params,
}: {
  params: Promise<{ id: string }>
}) {
  return (
    <Suspense fallback={<p>loading</p>}>
      <FeaturedId params={params} />
    </Suspense>
  )
}
