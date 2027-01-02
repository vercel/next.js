import { Suspense } from 'react'
import { getNotes } from '../data'

type Search = Promise<{ tag?: string }>

async function getEarlier() {
  await new Promise((resolve) => setTimeout(resolve, 100))
  return 'Earlier notes'
}

async function Notes({ searchParams }: { searchParams: Search }) {
  const { tag } = await searchParams
  return <p>{tag ? (await getNotes(tag)).join(', ') : await getEarlier()}</p>
}

// What this page waited for first is not what a later visit waits for.
export default function Page({ searchParams }: { searchParams: Search }) {
  return (
    <main>
      <h1>Earlier</h1>
      <Suspense fallback={<p>Loading</p>}>
        <Notes searchParams={searchParams} />
      </Suspense>
    </main>
  )
}
