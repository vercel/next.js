import { unstable_cache } from 'next/cache'

export const revalidate = 60

// Rendered on demand and cached, so the test can purge the tag mid-render.
export function generateStaticParams() {
  return []
}

const getCachedData = unstable_cache(
  async (id) => ({ id, generatedAt: Date.now() }),
  ['purge-between-reads'],
  { revalidate: 60, tags: ['purge-between-reads'] }
)

export default async function Page({ params }) {
  const { id } = await params

  const first = await getCachedData(id)

  // The test purges the tag, then lets the render continue.
  await new Promise((resolve) => {
    globalThis.resumeRender = resolve
    console.log('[PURGE TEST] first read done')
  })

  const second = await getCachedData(id)

  return (
    <>
      <div id="first">{JSON.stringify(first)}</div>
      <div id="second">{JSON.stringify(second) ?? 'undefined'}</div>
    </>
  )
}
