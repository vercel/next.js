import { NextResponse, type NextRequest } from 'next/server'

export function proxy(request: NextRequest) {
  // As an app does that serves variants of its pages from a segment of its own.
  if (request.nextUrl.pathname.startsWith('/by-proxy/')) {
    const to = request.nextUrl.clone()
    to.pathname = to.pathname.slice('/by-proxy'.length)
    return NextResponse.rewrite(to)
  }
  if (request.nextUrl.pathname === '/account') {
    if (request.nextUrl.searchParams.get('team') === 'unknown') {
      return NextResponse.redirect(
        new URL('/account?team=default', request.url)
      )
    }
    return request.cookies.get('session')?.value === 's3cr3t' &&
      request.cookies.get('team')?.value === 'x'
      ? NextResponse.next()
      : NextResponse.redirect(new URL('/streaming', request.url))
  }
  if (request.nextUrl.searchParams.has('proxy-throws')) {
    throw new Error('the proxy could not read its settings')
  }
  if (!request.nextUrl.searchParams.has('bypass')) return NextResponse.next()

  const headers = new Headers(request.headers)
  headers.set('cache-control', 'no-cache')
  return NextResponse.next({ request: { headers } })
}

export const config = {
  matcher: ['/streaming', '/account', '/by-proxy/:path*'],
}
