import { NextResponse } from 'next/server'

export function proxy() {
  const response = NextResponse.next()
  response.cookies.set('mw-cookie', 'from-proxy', { path: '/' })
  return response
}

export const config = {
  matcher: ['/api/proxy-cookie'],
}
