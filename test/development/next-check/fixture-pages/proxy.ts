import { NextResponse, type NextRequest } from 'next/server'

export function proxy(request: NextRequest) {
  if (request.nextUrl.pathname === '/away') {
    const url = new URL('/steady', request.url)
    // The same server, but another origin to a browser.
    url.hostname = '127.0.0.1'
    return NextResponse.redirect(url)
  }
  return request.cookies.has('session')
    ? NextResponse.next()
    : NextResponse.redirect(new URL('/steady', request.url))
}

export const config = { matcher: ['/account', '/away'] }
