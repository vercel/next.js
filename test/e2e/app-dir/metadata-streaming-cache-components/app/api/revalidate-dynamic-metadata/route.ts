import { revalidateTag } from 'next/cache'

export async function POST() {
  revalidateTag(
    'metadata-streaming-cache-components:dynamic-metadata-expired',
    { expire: 0 }
  )
  return new Response('revalidated')
}
