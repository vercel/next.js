import { NextResponse, type NextRequest } from 'next/server'

export function proxy(request: NextRequest) {
  return request.cookies.has('session')
    ? NextResponse.next()
    : NextResponse.redirect(new URL('/steady', request.url))
}

export const config = { matcher: ['/account'] }
