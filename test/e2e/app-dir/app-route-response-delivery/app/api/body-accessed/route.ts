import { connection, NextResponse } from 'next/server'

class FormattedResponse extends NextResponse {
  get body() {
    return new Response('formatted').body
  }
}

export async function GET(request: Request) {
  await connection()
  const mode = new URL(request.url).searchParams.get('mode')
  if (mode === 'override') return new FormattedResponse('source')
  if (mode === 'frozen') {
    const response = new NextResponse(new TextEncoder().encode('bytes'))
    Object.freeze(response)
    return response
  }
  const res = NextResponse.json({ fallback: 'streamed' })
  const hasStream = res.body instanceof ReadableStream
  res.headers.set('x-had-stream', String(hasStream))
  return res
}
