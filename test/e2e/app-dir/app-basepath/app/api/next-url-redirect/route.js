import { NextResponse } from 'next/server'

export const dynamic = 'force-dynamic'

export function GET(request) {
  const url = request.nextUrl.clone()
  url.pathname = '/another'
  return NextResponse.redirect(url)
}
