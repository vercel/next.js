import { NextResponse, type NextRequest } from 'next/server'

// A fixture credential only; the requests that repeat the key omit it.
export function middleware(request: NextRequest) {
  if (request.headers.get('authorization') !== 'Bearer fixture-token') {
    return NextResponse.json(
      { error: 'authentication required', guard: 'middleware' },
      { status: 401, headers: { 'x-matcher-guard': 'executed' } }
    )
  }
  const response = NextResponse.next()
  response.headers.set('x-matcher-guard', 'executed')
  return response
}

export const config = {
  matcher: [
    {
      source: '/api/has',
      has: [{ type: 'query', key: 'resource', value: 'private' }],
    },
    {
      source: '/api/missing',
      missing: [{ type: 'query', key: 'resource', value: 'public' }],
    },
    {
      source: '/api/control',
      has: [{ type: 'query', key: 'resource', value: 'private' }],
    },
  ],
}
