import { Suspense } from 'react'
import { getNotes } from '../../data'

async function Story({ params }: PageProps<'/story/[slug]'>) {
  const { slug } = await params
  const notes = await getNotes(slug)
  return <div style={{ height: 60 }}>{notes.join(', ')}</div>
}

// Without `generateStaticParams` every story has the same static shell.
export default function Page({ params }: PageProps<'/story/[slug]'>) {
  return (
    <main>
      <h1>Story</h1>
      <Suspense fallback={<div style={{ height: 20 }}>Loading story</div>}>
        <Story params={params} />
      </Suspense>
      <button id="save">Save</button>
    </main>
  )
}
