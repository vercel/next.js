import { NextResponse, type NextRequest } from 'next/server'

export function proxy(request: NextRequest) {
  const headers = new Headers(request.headers)
  headers.set('x-mw', 'mw one')
  return NextResponse.next({ request: { headers } })
}
