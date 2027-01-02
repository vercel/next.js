import { revalidateTag } from 'next/cache'
import type { NextRequest } from 'next/server'

export async function POST(request: NextRequest) {
  const slug = request.nextUrl.searchParams.get('slug')
  revalidateTag(`param-value:${slug}`, { expire: 0 })
  return Response.json({ revalidated: true })
}
