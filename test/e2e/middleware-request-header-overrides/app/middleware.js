import { NextResponse } from 'next/server'

/**
 * @param {import('next/server').NextRequest} request
 */
export async function middleware(request) {
  const headers = new Headers(request.headers)
  headers.set('x-from-middleware', 'hello-from-middleware')

  const removeHeaders = request.nextUrl.searchParams.get('remove-headers')
  if (removeHeaders) {
    for (const key of removeHeaders.split(',')) {
      headers.delete(key)
    }
  }

  const updateHeader = request.nextUrl.searchParams.get('update-headers')
  if (updateHeader) {
    for (const kv of updateHeader.split(',')) {
      const [key, value] = kv.split('=')
      headers.set(key, value)
    }
  }

  const response = NextResponse.next({
    request: {
      headers,
    },
  })
  if (request.nextUrl.searchParams.has('replace-on-response')) {
    response.headers.set('x-from-client', 'from-response')
  }
  return response
}
