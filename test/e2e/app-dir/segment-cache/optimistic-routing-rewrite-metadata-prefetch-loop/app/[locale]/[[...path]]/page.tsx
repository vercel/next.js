import { Suspense } from 'react'
import { connection } from 'next/server'

type Params = Promise<{ locale: string; path?: string[] }>

// The title reads the param, so the router caches it separately per path.
export async function generateMetadata({ params }: { params: Params }) {
  const { path = [] } = await params
  return { title: `Title of ${path.join('/')}` }
}

async function Content({ params }: { params: Params }) {
  await connection()
  const { path = [] } = await params
  return <h1 id="page">{`Page: ${path.join('/')}`}</h1>
}

export default function Page({ params }: { params: Params }) {
  return (
    <Suspense fallback={<p>Loading...</p>}>
      <Content params={params} />
    </Suspense>
  )
}
