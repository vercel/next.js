import { NextRequest, NextResponse } from 'next/server'

export const config = {
  matcher: [
    '/redirect-target',
    { source: '/target', has: [{ type: 'cookie', key: 'rewrite-target' }] },
  ],
}

export default function proxy(req: NextRequest) {
  if (req.nextUrl.pathname === '/target') {
    return NextResponse.rewrite(new URL('/hub-b', req.url))
  }
  return NextResponse.redirect(new URL('/target', req.url))
}
