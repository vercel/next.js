import { Suspense } from 'react'

type Props = PageProps<'/search-params-unused/[slug]'>

export async function generateStaticParams() {
  return [{ slug: 'static' }]
}

export default async function Page(props: Props) {
  'use cache'

  return (
    <Suspense fallback={null}>
      <PageInner {...props} />
    </Suspense>
  )
}

async function PageInner({ params }: Props) {
  const { slug } = await params
  return <h1>Page {slug}</h1>
}
