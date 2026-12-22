import { revalidateTag } from 'next/cache'

export async function POST() {
  revalidateTag('purge-between-reads', 'max')
  return new Response(null, { status: 204 })
}
