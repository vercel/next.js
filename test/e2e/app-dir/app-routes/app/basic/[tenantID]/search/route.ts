import { type NextRequest } from 'next/server'

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ tenantID: string }> }
) {
  return Response.json({
    params: await params,
    search: request.nextUrl.searchParams.get('search'),
  })
}
