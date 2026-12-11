import { NextResponse } from 'next/server'

export function proxy() {
  return NextResponse.next({ headers: { 'x-from-proxy': 'true' } })
}

export const config = {
  matcher: ['/other'],
}
