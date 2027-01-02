import { NextResponse, type NextRequest } from 'next/server'

// Sites that serve a market's homepage at `/` rewrite it to the market route,
// e.g. based on the host. A fixed market stands in for that lookup.
export function proxy(request: NextRequest) {
  return NextResponse.rewrite(new URL('/de', request.url))
}

export const config = {
  matcher: '/',
}
