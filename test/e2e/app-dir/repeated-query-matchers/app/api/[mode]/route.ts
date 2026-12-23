import { type NextRequest } from 'next/server'

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ mode: string }> }
) {
  const { mode } = await context.params
  if (!['has', 'missing', 'control'].includes(mode)) {
    return Response.json({ error: 'not found' }, { status: 404 })
  }
  const resource = request.nextUrl.searchParams.get('resource')
  if (
    mode === 'control' &&
    resource === 'private' &&
    request.headers.get('authorization') !== 'Bearer fixture-token'
  ) {
    return Response.json(
      { error: 'authentication required', guard: 'handler' },
      { status: 401 }
    )
  }
  if (resource !== 'private' && resource !== 'public') {
    return Response.json({ error: 'unknown resource' }, { status: 400 })
  }
  return Response.json({
    resource,
    values: request.nextUrl.searchParams.getAll('resource'),
    document:
      resource === 'private'
        ? 'PRIVATE_DOCUMENT_FIXTURE'
        : 'PUBLIC_DOCUMENT_FIXTURE',
  })
}
