import { NextResponse, type NextRequest } from 'next/server'

export function proxy(request: NextRequest) {
  if (!request.nextUrl.searchParams.has('bypass')) return NextResponse.next()

  const headers = new Headers(request.headers)
  headers.set('cache-control', 'no-cache')
  return NextResponse.next({ request: { headers } })
}

export const config = { matcher: '/streaming' }
