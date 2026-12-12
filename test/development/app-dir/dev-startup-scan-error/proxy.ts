import { NextRequest, NextResponse } from 'next/server'

export function proxy(request: NextRequest) {
  if (
    request.nextUrl.pathname === '/secret.txt' &&
    request.headers.get('authorization') !== 'Bearer test'
  ) {
    return new NextResponse('unauthorized', { status: 401 })
  }
  return NextResponse.next()
}
