import { NextRequest, NextResponse } from 'next/server'

export function proxy(request: NextRequest) {
  const { basePath, locale, pathname, searchParams } = request.nextUrl
  const response = NextResponse.next()
  response.headers.set('req-url-basepath', basePath)
  response.headers.set('req-url-locale', locale)
  response.headers.set('req-url-pathname', pathname)
  response.headers.set('req-url-query', searchParams.get('foo') ?? '')
  return response
}
