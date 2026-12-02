import { cookies } from 'next/headers'
import { connection } from 'next/server'
import { Suspense } from 'react'

type Params = { item: string }

// Only the metadata reads session data (cookies), except for the public item.
export async function generateMetadata({
  params,
}: {
  params: Promise<Params>
}) {
  const { item } = await params
  if (item === 'public') {
    return { title: 'Public metadata title' }
  }
  const cookieStore = await cookies()
  return {
    title: `Metadata title for ${item}: ${cookieStore.get('account')?.value ?? 'guest'}`,
  }
}

// The page reads no runtime data. It has a dynamic hole, which a runtime
// prefetch can't fill either.
export default function Page({ params }: { params: Promise<Params> }) {
  return (
    <main>
      <Suspense fallback={<p>Loading item...</p>}>
        <Item params={params} />
      </Suspense>
      <Suspense fallback="Waiting for the metadata navigation...">
        <Content />
      </Suspense>
    </main>
  )
}

async function Item({ params }: { params: Promise<Params> }) {
  const { item } = await params
  return <p id="item">{`Metadata item: ${item}`}</p>
}

async function Content() {
  await connection()
  return 'Metadata navigation content'
}
