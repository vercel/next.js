import { NextResponse, type NextRequest } from 'next/server'

export function GET(request: NextRequest) {
  return NextResponse.redirect(
    new URL('/static-search-scroll?page=2', request.url)
  )
}
