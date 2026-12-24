import { revalidateTag, unstable_cache } from 'next/cache'
import { connection, NextResponse } from 'next/server'

export async function GET(request: Request) {
  await connection()
  const { searchParams } = new URL(request.url)
  const key = searchParams.get('key') || 'default'
  const tag = `app-route-response-delivery:204:${key}`

  if (searchParams.get('read') === '1') {
    const getCached = unstable_cache(
      async () => ({ value: `${Date.now()}-${Math.random()}` }),
      ['app-route-response-delivery-204', key],
      { tags: [tag], revalidate: false }
    )
    return NextResponse.json(await getCached())
  }

  // Schedule revalidateTag two microtasks out so it runs strictly after
  // finalizeResponse/resolvePendingRevalidations (when the queue is still
  // empty) and before response close flushes AfterContext revalidations.
  void Promise.resolve().then(() =>
    Promise.resolve().then(() => {
      revalidateTag(tag, { expire: 0 })
    })
  )
  return new Response(null, { status: 204 })
}
