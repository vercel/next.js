import { NextResponse, type NextRequest } from 'next/server'

export function proxy(request: NextRequest) {
  // Pages behind a sign-in: one by a cookie, one by a header.
  if (request.nextUrl.pathname === '/vault') {
    return request.cookies.get('session')?.value === 'abc'
      ? NextResponse.next()
      : NextResponse.redirect(new URL('/login', request.url))
  }
  if (request.nextUrl.pathname === '/team') {
    return request.headers.get('x-team') === 'docs'
      ? NextResponse.next()
      : NextResponse.redirect(new URL('/login', request.url))
  }
  if (!request.nextUrl.searchParams.has('bypass')) return NextResponse.next()

  const headers = new Headers(request.headers)
  headers.set('cache-control', 'no-cache')
  return NextResponse.next({ request: { headers } })
}

export const config = { matcher: ['/streaming', '/vault', '/team'] }
