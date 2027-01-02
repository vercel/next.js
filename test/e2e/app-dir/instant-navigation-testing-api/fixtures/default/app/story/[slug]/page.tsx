import { Suspense } from 'react'

// Without `generateStaticParams` every story has the same static shell.
export default function StoryPage({
  params,
}: {
  params: Promise<{ slug: string }>
}) {
  return (
    <main>
      <h1>Story</h1>
      <Suspense fallback={<p>Loading summary...</p>}>
        <Summary />
      </Suspense>
      <Suspense fallback={<p data-testid="story-fallback">Loading story...</p>}>
        <Story params={params} />
      </Suspense>
    </main>
  )
}

async function Summary() {
  'use cache'
  // The first render of the shell waits for this cache to fill, so that a
  // second document requested at the same time arrives while it is in flight.
  await new Promise((resolve) => setTimeout(resolve, 1500))
  return <p>Summary</p>
}

async function Story({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params
  await new Promise((resolve) => setTimeout(resolve, 100))
  return <p data-testid="story-content">story: {slug}</p>
}
