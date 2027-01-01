import { NextRequest, NextResponse } from 'next/server'

export function GET(request: NextRequest) {
  const target = request.nextUrl.searchParams.get('to')
  if (!target) {
    return new NextResponse('Missing ?to', { status: 400 })
  }
  return NextResponse.redirect(target, 307)
}
