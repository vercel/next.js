import { NextResponse, type NextRequest } from 'next/server'
export function proxy(req: NextRequest) {
  const headers = new Headers(req.headers)
  headers.set(
    'x-proxy-count',
    String(Number(headers.get('x-proxy-count') || 0) + 1)
  )
  if (req.nextUrl.pathname === '/proxy-target') {
    const destination = req.nextUrl.clone()
    destination.pathname = '/native/proxy'
    return NextResponse.rewrite(destination, {
      request: { headers },
    })
  }
  if (
    req.nextUrl.pathname === '/adapter-static' &&
    req.nextUrl.searchParams.has('resource') &&
    req.nextUrl.searchParams.get('resource') !== 'public'
  ) {
    return new NextResponse(null, { status: 403 })
  }
  const response = NextResponse.next({ request: { headers } })
  response.headers.append('Vary', 'X-Proxy')
  response.headers.append('Link', '</proxy.css>; rel=preload')
  return response
}
export const config = {
  matcher: [
    '/native/:path*',
    '/rewritten/:path*',
    '/proxy-target',
    '/adapter-static',
  ],
}
