import { NextResponse, type NextRequest } from 'next/server'

export function proxy(request: NextRequest) {
  const { searchParams } = request.nextUrl
  const response = NextResponse.next()

  if (searchParams.has('set-cookie')) {
    response.cookies.set('session', 'user-a')
  }

  const cacheControl = searchParams.get('cache-control')
  if (cacheControl) {
    response.headers.set('Cache-Control', cacheControl)
  }

  return response
}
