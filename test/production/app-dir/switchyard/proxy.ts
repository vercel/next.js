import { NextResponse, type NextRequest } from 'next/server'

export function proxy(request: NextRequest) {
  const headers = new Headers()
  if (request.nextUrl.searchParams.has('replace')) {
    headers.set('x-probe', 'replacement')
  }
  return NextResponse.rewrite(
    `http://localhost:${process.env.SWITCHYARD_TEST_EXTERNAL_PORT}/body`,
    { request: { headers } }
  )
}

export const config = { matcher: '/proxy-body/:path*' }
