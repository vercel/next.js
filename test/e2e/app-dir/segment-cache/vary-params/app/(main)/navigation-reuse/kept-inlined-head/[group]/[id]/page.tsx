import { cookies } from 'next/headers'
import { connection } from 'next/server'
import { Suspense } from 'react'

type Params = { group: string; id: string }

// Reads the group, but not the id. Reads cookies, except for the public
// group.
export async function generateMetadata({
  params,
}: {
  params: Promise<Params>
}) {
  const { group } = await params
  if (group === 'public') {
    return { title: 'Public kept head' }
  }
  const cookieStore = await cookies()
  return {
    title: `Kept head for ${cookieStore.get('account')?.value ?? 'guest'}`,
  }
}

async function PageId({ params }: { params: Promise<Params> }) {
  const { id } = await params
  return <p id="page-id">{`Kept head page id: ${id}`}</p>
}

async function Content() {
  await connection()
  return 'Kept head navigation content'
}

export default function Page({ params }: { params: Promise<Params> }) {
  return (
    <>
      <Suspense fallback={<p>Loading page id...</p>}>
        <PageId params={params} />
      </Suspense>
      <Suspense fallback="Waiting for the navigation...">
        <Content />
      </Suspense>
    </>
  )
}
