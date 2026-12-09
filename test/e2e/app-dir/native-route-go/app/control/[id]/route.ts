import type { NextRequest } from 'next/server'

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  return Response.json({
    id: (await params).id,
    path: request.nextUrl.pathname,
    search: request.nextUrl.search,
  })
}
