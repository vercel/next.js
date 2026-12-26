import { Suspense } from 'react'

export function generateStaticParams() {
  return [{ slug: '100%' }]
}

async function EncodedSlug({ params }: { params: Promise<{ slug: string }> }) {
  return <p id="slug">{(await params).slug}</p>
}

export default function EncodedPage({
  params,
}: {
  params: Promise<{ slug: string }>
}) {
  return (
    <Suspense fallback={<p>loading</p>}>
      <EncodedSlug params={params} />
    </Suspense>
  )
}
