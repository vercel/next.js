import { NextRequest, NextResponse } from 'next/server'

export const config = {
  matcher: [
    '/redirect-target',
    { source: '/target', has: [{ type: 'cookie', key: 'rewrite-target' }] },
  ],
}

export default function proxy(req: NextRequest) {
  // With the rewrite-target cookie set, /target serves /hub-b, to test that a
  // prepared navigation recovers when a rewrite changes the route after the
  // prefetch.
  if (req.nextUrl.pathname === '/target') {
    return NextResponse.rewrite(new URL('/hub-b', req.url))
  }
  // Redirects /redirect-target to /target, to test that a prepared navigation
  // whose request is redirected doesn't navigate on its own.
  return NextResponse.redirect(new URL('/target', req.url))
}
