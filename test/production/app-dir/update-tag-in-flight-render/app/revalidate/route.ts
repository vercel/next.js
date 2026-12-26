import { revalidateTag } from 'next/cache'

export async function POST() {
  revalidateTag('update-tag-in-flight-render', { expire: 0 })
  return Response.json({ revalidated: true })
}
