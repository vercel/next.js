import { NextResponse, type NextRequest } from 'next/server'

export function proxy(request: NextRequest) {
  const url = request.nextUrl.clone()
  if (url.search === '') {
    return NextResponse.next()
  }

  switch (url.pathname) {
    case '/query-order-extra':
      url.searchParams.append('extra', '1')
      return NextResponse.rewrite(url)
    // The values route is only visited with a single repeated key, so there
    // the reversal changes the order of its values and nothing else.
    case '/query-order-values':
    case '/query-order-reverse':
      url.search = new URLSearchParams(
        [...url.searchParams].reverse()
      ).toString()
      return NextResponse.rewrite(url)
    case '/query-order-redirect':
      if (url.search.startsWith('?from=')) {
        return NextResponse.next()
      }
      url.searchParams.sort()
      return NextResponse.redirect(url)
    default:
      url.searchParams.sort()
      return NextResponse.rewrite(url)
  }
}

export const config = {
  matcher: [
    '/query-order-reorder',
    '/query-order-reverse',
    '/query-order-values',
    '/query-order-extra',
    '/query-order-redirect',
    '/query-order-stale-time',
  ],
}
