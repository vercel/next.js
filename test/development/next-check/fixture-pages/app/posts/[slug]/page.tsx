import { Suspense } from 'react'
import { getNotes } from '../../data'

export function generateStaticParams() {
  return [{ slug: 'built' }]
}

async function getPost(slug: string) {
  'use cache'
  return getNotes(slug)
}

async function Post({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params
  const notes = await getPost(slug)
  return (
    <ul style={{ margin: 0 }}>
      {notes.map((note) => (
        <li key={note}>{note}</li>
      ))}
    </ul>
  )
}

export default function Page({
  params,
}: {
  params: Promise<{ slug: string }>
}) {
  return (
    <main>
      <Suspense fallback={<p style={{ margin: 0 }}>Loading post</p>}>
        <Post params={params} />
      </Suspense>
      <button>Save</button>
    </main>
  )
}
