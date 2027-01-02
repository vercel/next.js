import { Suspense } from 'react'

const slides = Array.from({ length: 83 }, (_, i) => ({ slide: String(i + 1) }))

export function generateStaticParams() {
  return slides
}

async function SlideTitle({ params }: { params: Promise<{ slide: string }> }) {
  const { slide } = await params
  return <h1 id="slide">Slide {slide}</h1>
}

export default function Page({
  params,
}: {
  params: Promise<{ slide: string }>
}) {
  return (
    <Suspense fallback={<p>loading</p>}>
      <SlideTitle params={params} />
    </Suspense>
  )
}
