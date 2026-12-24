import { type NextRequest, connection } from 'next/server'

export async function GET(request: NextRequest) {
  await connection()
  const mode = request.nextUrl.searchParams.get('mode')

  if (mode === 'empty') {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.close()
      },
    })
    return new Response(stream, {
      status: 200,
      headers: { 'content-type': 'text/plain' },
    })
  }

  if (mode === 'first-chunk-error') {
    const stream = new ReadableStream<Uint8Array>({
      pull() {
        throw new Error('first-chunk-stream-error')
      },
    })
    return new Response(stream, {
      status: 200,
      headers: { 'content-type': 'text/plain' },
    })
  }

  if (mode === 'locked') {
    const stream = new ReadableStream<Uint8Array>({
      start() {},
    })
    const response = new Response(stream, {
      status: 200,
      headers: { 'content-type': 'text/plain' },
    })
    stream.getReader()
    return response
  }

  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(encoder.encode('chunk-1:'))
      await new Promise((resolve) => setTimeout(resolve, 15))
      controller.enqueue(encoder.encode('chunk-2'))
      controller.close()
    },
  })
  return new Response(stream, {
    status: 200,
    headers: {
      'content-type': 'text/plain',
      'set-cookie': 'stream_a=1; Path=/, stream_b=2; Path=/',
    },
  })
}
